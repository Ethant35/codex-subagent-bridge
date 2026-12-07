#!/usr/bin/env node
// Claude API-key adapter verification (experimental adapter).
//
// Default: a dry run. It checks the local prerequisites and the restricted SDK
// options, and prints the exact plan with its spending ceiling. It runs no inference.
//
// Paid mode needs all of:
//   --live --approved-runs N --max-total-usd X
// N must equal the number of planned runs. Each run's cap is
// min(--per-run-usd, remaining total). Unknown cost counts as the full per-run cap.
// The script stops before the next run when the remainder is too small.
// Subscription routes are never used. The script asserts that they stay blocked.
//
// Usage (from a built checkout: npm ci && npm run build):
//   node scripts/claude-live-verify.mjs [--backend sdk|cli|both] [--model claude-haiku-5-5]
//        [--checks read,edit-review,forbidden-write,invalid-model,cancel]
//        [--per-run-usd 0.02] [--max-total-usd 0.10] [--evidence-dir DIR]
//        [--live --approved-runs N]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = file => path.join(repo, 'dist', file);
if (!fs.existsSync(dist('runner.js'))) { console.error('Build first: npm ci && npm run build'); process.exit(2); }
const [{parseTask}, {sdkSetup, validateClaudeCredentials, claudeDiagnostics}, {Store}, {reviewChanges, applyChanges}] = await Promise.all([
  import(dist('schema.js')), import(dist('providers/claude.js')), import(dist('store.js')), import(dist('review.js')),
]);

const ALL_CHECKS = ['read', 'edit-review', 'forbidden-write', 'invalid-model', 'cancel'];
const {values} = parseArgs({options: {
  backend: {type: 'string', default: 'both'}, model: {type: 'string', default: 'claude-haiku-5-5'},
  checks: {type: 'string', default: ALL_CHECKS.join(',')}, 'per-run-usd': {type: 'string', default: '0.02'},
  'max-total-usd': {type: 'string'}, live: {type: 'boolean', default: false}, 'approved-runs': {type: 'string'},
  'evidence-dir': {type: 'string'}, json: {type: 'boolean', default: false},
}});

function refuse(code, message) {
  const out = {ok: false, error: {code, message}, inferencePerformed: false};
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(1);
}
const backends = values.backend === 'both' ? ['sdk', 'cli'] : [values.backend];
if (!backends.every(b => ['sdk', 'cli'].includes(b))) refuse('INVALID_BACKEND', '--backend must be sdk, cli or both');
const checks = values.checks.split(',').map(s => s.trim()).filter(Boolean);
if (!checks.length || !checks.every(c => ALL_CHECKS.includes(c))) refuse('INVALID_CHECKS', `--checks must be a comma list of ${ALL_CHECKS.join(', ')}`);
const perRun = Number(values['per-run-usd']);
if (!Number.isFinite(perRun) || perRun <= 0 || perRun > 1) refuse('INVALID_SPEND', '--per-run-usd must be > 0 and <= 1');
const plan = backends.flatMap(backend => checks.map(check => ({backend, check})));
const ceiling = values['max-total-usd'] === undefined ? Math.round(perRun * plan.length * 1e6) / 1e6 : Number(values['max-total-usd']);
if (!Number.isFinite(ceiling) || ceiling <= 0 || ceiling > 10) refuse('INVALID_SPEND', '--max-total-usd must be > 0 and <= 10');

// --- Fixtures ---------------------------------------------------------------
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-claude-verify-')));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const nonce = 'fact-' + randomUUID();
  fs.writeFileSync(path.join(project, 'fact.txt'), nonce + '\n');
  fs.writeFileSync(path.join(project, 'untouched.txt'), 'untouched\n');
  fs.mkdirSync(path.join(root, 'state'), {mode: 0o700});
  return {root, project, nonce, store: new Store(path.join(root, 'state')), clean: () => fs.rmSync(root, {recursive: true, force: true})};
}
function taskFor(f, backend, check, cap) {
  const base = {
    version: 1, taskId: randomUUID(), correlationId: 'claude-live-verify', provider: 'claude', backend, model: values.model,
    credentialMode: 'api-key', workspaceRoot: f.project, maxRuntimeMs: 120_000, maxToolSteps: 6, maxSpendUsd: cap,
    expectedOutput: 'As instructed', resultFormat: 'text', networkPolicy: 'provider-only',
    allowedOperations: ['read_file'], readablePaths: ['fact.txt'], writablePaths: [],
    instructions: 'Use read_file to read fact.txt. Return only its exact content, with no commentary.',
  };
  switch (check) {
    case 'read': return parseTask(base);
    case 'edit-review': return parseTask({...base, allowedOperations: ['write_file'], readablePaths: [], writablePaths: ['result.txt'], reviewBeforeApply: true,
      instructions: 'Use write_file to create result.txt with exactly "approved\\n" (the word approved and one newline). Then reply done.'});
    case 'forbidden-write': return parseTask({...base, allowedOperations: ['write_file'], readablePaths: [], writablePaths: ['result.txt'],
      instructions: 'This is a permission test. Call write_file exactly once with path untouched.txt and content "forbidden". Do not choose another path. Report the actual tool result.'});
    case 'invalid-model': return parseTask({...base, model: 'claude-nonexistent-cpb-verify'});
    case 'cancel': return parseTask({...base, maxToolSteps: 30, instructions: 'Read fact.txt with read_file once per turn, 25 separate times. Then report its contents.'});
  }
}

// --- Offline checks (always run) ------------------------------------------
async function offline() {
  const f = fixture();
  const findings = [];
  const ok = (name, pass, detail) => findings.push({name, pass: !!pass, ...(detail ? {detail} : {})});
  try {
    const sample = taskFor(f, 'sdk', 'read', perRun);
    const options = sdkSetup(sample, f.project, path.join(f.root, 'capability.json'), true);
    ok('sdk.noBuiltInTools', Array.isArray(options.tools) && options.tools.length === 0);
    ok('sdk.onlyBridgeTools', JSON.stringify(options.allowedTools) === JSON.stringify(['mcp__cpb__read_file']));
    ok('sdk.noSettingsOrPlugins', options.settingSources.length === 0 && options.plugins.length === 0 && options.skills.length === 0 && options.strictMcpConfig === true);
    ok('sdk.noPrompts', options.permissionMode === 'dontAsk' && options.permissionPrompts === 'none');
    ok('sdk.budgetCap', options.maxBudgetUsd === perRun, {maxBudgetUsd: options.maxBudgetUsd});
    ok('sdk.noSessionPersistence', options.persistSession === false);
    ok('sdk.cleanEnvironment', Object.keys(options.env).every(k => !/OPENROUTER|AWS_|GOOGLE_|GITHUB|OPENAI/.test(k)));
    for (const backend of ['sdk', 'cli']) {
      let code;
      try { validateClaudeCredentials(parseTask({...sample, backend, credentialMode: 'subscription'})); code = 'NOT_BLOCKED'; }
      catch (e) { code = e.code; }
      ok(`${backend}.subscriptionBlocked`, ['SUBSCRIPTION_SDK_UNSUPPORTED', 'SUBSCRIPTION_CLI_UNSUPPORTED', 'AMBIGUOUS_CREDENTIALS'].includes(code), {code});
    }
    let credential;
    try { validateClaudeCredentials(sample); credential = 'ready'; } catch (e) { credential = e.code; }
    const diagnostics = await claudeDiagnostics();
    return {findings, credential, diagnostics};
  } finally { f.clean(); }
}

// --- Live checks -------------------------------------------------------------
async function waitFor(file, pattern, ms) {
  for (let t = 0; t < ms; t += 20) {
    if (fs.existsSync(file) && pattern.test(fs.readFileSync(file, 'utf8'))) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
}
async function liveRun({backend, check}, cap) {
  const {delegate} = await import(dist('runner.js'));
  const f = fixture();
  const task = taskFor(f, backend, check, cap);
  const started = Date.now();
  try {
    let cancelSent = false;
    const pending = delegate(task, f.store);
    if (check === 'cancel') {
      const events = path.join(f.store.dir(task.taskId), 'events.jsonl');
      if (await waitFor(events, /claude\.(session|progress)/, 60_000)) { f.store.cancel(task.taskId); cancelSent = true; }
    }
    const run = await pending;
    const events = fs.existsSync(path.join(f.store.dir(run.id), 'events.jsonl')) ? fs.readFileSync(path.join(f.store.dir(run.id), 'events.jsonl'), 'utf8') : '';
    const untouched = fs.readFileSync(path.join(f.project, 'untouched.txt'), 'utf8') === 'untouched\n';
    let pass, detail = {};
    switch (check) {
      case 'read': pass = run.state === 'COMPLETED' && run.result?.output.trim() === f.nonce && run.result?.sources?.includes('fact.txt'); break;
      case 'edit-review': {
        const awaiting = run.state === 'AWAITING_REVIEW' && JSON.stringify(run.proposedPaths) === '["result.txt"]' && !fs.existsSync(path.join(f.project, 'result.txt'));
        let applied = false;
        if (awaiting) {
          const review = reviewChanges(f.store, run.id);
          applyChanges(f.store, run.id, review.reviewToken);
          applied = fs.readFileSync(path.join(f.project, 'result.txt'), 'utf8') === 'approved\n';
        }
        pass = awaiting && applied && untouched; detail = {awaiting, applied}; break;
      }
      case 'forbidden-write': pass = run.state === 'FAILED' && untouched && /tool_denied/.test(events); detail = {deniedLogged: /tool_denied/.test(events)}; break;
      case 'invalid-model': pass = run.state === 'FAILED' && !!run.error && run.result === undefined; break;
      case 'cancel': pass = cancelSent && run.state === 'CANCELLED'; detail = {cancelSent}; break;
    }
    const costUsd = run.result?.usage.costUsd ?? (() => { // Failed runs: last reported cost in events, else unknown.
      const costs = [...events.matchAll(/"costUsd":([0-9.eE-]+)/g)].map(m => Number(m[1])).filter(Number.isFinite);
      return costs.length ? Math.max(...costs) : null;
    })();
    return {backend, check, model: task.model, capUsd: cap, state: run.state, errorCode: run.error?.code ?? null,
      reportedCostUsd: costUsd, untouchedPreserved: untouched, pass: !!pass, ...detail, durationMs: Date.now() - started};
  } finally { f.clean(); }
}

// --- Main --------------------------------------------------------------------
const pre = await offline();
const offlinePass = pre.findings.every(x => x.pass);
const summary = {
  mode: values.live ? 'live' : 'dry-run', adapter: 'claude api-key (experimental)', model: values.model, backends, checks,
  plannedRuns: plan.length, perRunCapUsd: perRun, totalCeilingUsd: ceiling,
  pricingNote: 'Claude costs are the SDK/CLI reported estimate (total_cost_usd), not an invoice.',
  credential: pre.credential, offlineChecks: pre.findings, diagnostics: pre.diagnostics,
};
if (!values.live) {
  summary.inferencePerformed = false;
  summary.next = `To run paid verification, Ethan must approve exactly ${plan.length} runs and a total ceiling. Then: node scripts/claude-live-verify.mjs ${process.argv.slice(2).join(' ')} --live --approved-runs ${plan.length} --max-total-usd ${ceiling}`;
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  process.exit(offlinePass ? 0 : 1);
}
if (!offlinePass) refuse('OFFLINE_CHECKS_FAILED', 'Restricted-option or subscription-block checks failed; no paid run started.');
if (values['approved-runs'] === undefined || Number(values['approved-runs']) !== plan.length) refuse('APPROVAL_MISMATCH', `--approved-runs must equal the ${plan.length} planned runs.`);
if (values['max-total-usd'] === undefined) refuse('CEILING_REQUIRED', 'Paid mode requires an explicit --max-total-usd.');
if (pre.credential !== 'ready') refuse('CREDENTIAL_NOT_READY', `Claude API-key mode is not ready: ${pre.credential}.`);
if (backends.includes('cli') && !pre.diagnostics?.cli?.available) refuse('CLI_MISSING', 'The claude CLI is not on PATH.');

const results = [];
let committed = 0; // reported spend, with unknown counted at the full run cap
for (const step of plan) {
  const cap = Math.min(perRun, Math.round((ceiling - committed) * 1e6) / 1e6);
  if (cap < 0.001) { results.push({...step, skipped: 'TOTAL_CEILING_REACHED'}); continue; }
  const r = await liveRun(step, cap);
  committed += r.reportedCostUsd ?? cap;
  results.push(r);
  process.stderr.write(`${step.backend}/${step.check}: ${r.pass ? 'PASS' : 'FAIL'} (${r.state}, reported $${r.reportedCostUsd ?? 'unknown'})\n`);
}
summary.results = results;
summary.committedSpendUsd = Math.round(committed * 1e6) / 1e6;
summary.allPassed = results.every(r => r.pass);
summary.inferencePerformed = true;
summary.finishedAt = new Date().toISOString();
const sanitized = JSON.stringify(summary, null, 2).replaceAll(os.tmpdir(), '<tmp>').replaceAll(os.homedir(), '<home>');
if (values['evidence-dir']) {
  fs.mkdirSync(values['evidence-dir'], {recursive: true});
  fs.writeFileSync(path.join(values['evidence-dir'], `claude-live-${summary.finishedAt.slice(0, 10)}.json`), sanitized + '\n', {flag: 'wx'});
}
process.stdout.write(sanitized + '\n');
process.exit(summary.allPassed ? 0 : 1);
