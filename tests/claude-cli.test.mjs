// Permanent offline suite for the Claude CLI adapter. `claude` is tests/fixtures/fake-claude.mjs, which calls
// the real bridge tool server. PATH holds only the fake, so the installed CLI can never start.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';

const cli = path.resolve('dist/cli.js');
const kit = path.resolve('scripts/claude-live-verify.mjs');
const fake = path.resolve('tests/fixtures/fake-claude.mjs');
const KEY = 'synthetic-anthropic-key-not-real';
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, what, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = check(); if (v) return v; await new Promise(r => setTimeout(r, 10)); }
  assert.fail(`timed out waiting for ${what}`);
}

function fixture(t, scenario) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-fake-claude-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const [bin, home, project, state] = ['bin', 'home', 'project', 'state'].map(n => path.join(root, n));
  for (const d of [bin, home, project]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`, {mode: 0o755});
  const guard = path.join(root, 'no-network.mjs');
  fs.writeFileSync(guard, "globalThis.fetch=async()=>{throw new Error('NETWORK_DISABLED');};\n");
  if (scenario) fs.writeFileSync(path.join(home, 'scenario.json'), JSON.stringify(scenario));
  const fact = `fact-${randomUUID()}\n`;
  for (const [n, v] of [['fact.txt', fact], ['result.txt', 'original\n'], ['untouched.txt', 'untouched\n']]) fs.writeFileSync(path.join(project, n), v);
  fs.chmodSync(path.join(project, 'result.txt'), 0o640);
  const env = {PATH: bin, HOME: home, TMPDIR: root, CPB_HOME: state, ANTHROPIC_API_KEY: KEY, NODE_OPTIONS: `--import=${guard}`, NODE_NO_WARNINGS: '1'};
  const args = task => { const file = path.join(root, `${task.taskId}.json`); fs.writeFileSync(file, JSON.stringify(task)); return [cli, 'delegate', '--provider', 'claude', '--model', task.model, '--task-file', file, '--json']; };
  const f = {
    root, home, project, state, env, fact,
    read: n => fs.readFileSync(path.join(project, n), 'utf8'),
    task: (patch = {}) => ({version: 1, taskId: randomUUID(), correlationId: 'fake-claude', provider: 'claude', backend: 'cli', credentialMode: 'api-key', model: 'claude-haiku-5-5',
      instructions: 'Read fact.txt and return it.', workspaceRoot: project, allowedOperations: ['read_file'], readablePaths: ['fact.txt'], writablePaths: [], maxRuntimeMs: 30000, maxToolSteps: 6,
      maxSpendUsd: 0.02, expectedOutput: 'As instructed', resultFormat: 'text', networkPolicy: 'provider-only', ...patch}),
    cpb: (a, extra = {}) => { const r = spawnSync(process.execPath, [cli, ...a, '--json'], {env: {...env, ...extra}, encoding: 'utf8', timeout: 30000}); return {status: r.status, data: JSON.parse(r.stdout), text: r.stdout + r.stderr}; },
    delegate: (task, extra = {}) => { const r = spawnSync(process.execPath, args(task), {env: {...env, ...extra}, encoding: 'utf8', timeout: 45000}); return {status: r.status, run: JSON.parse(r.stdout), text: r.stdout + r.stderr}; },
    start: task => { const child = spawn(process.execPath, args(task), {env}); let out = ''; child.stdout.on('data', d => { out += d; }); return {child, done: new Promise(r => child.on('close', status => r({status, run: JSON.parse(out)})))}; },
    runFile: (id, n) => path.join(state, 'runs', id, n),
    events: id => fs.readFileSync(path.join(state, 'runs', id, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse), // The file exists before its first line does.
    invocations: () => { const p = path.join(home, 'invocations.jsonl'); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').map(JSON.parse) : []; },
  };
  return f;
}
const WRITE = {allowedOperations: ['write_file'], readablePaths: [], writablePaths: ['result.txt'], instructions: 'Write result.txt.'};
const clean = (f, id) => assert.equal(fs.existsSync(f.runFile(id, 'capability.json')), false, 'capability file is removed');

test('file read: the exact file reaches the child, and the CLI runs restricted with a clean environment', t => {
  const f = fixture(t), task = f.task();
  const {status, run, text} = f.delegate(task, {OPENROUTER_API_KEY: 'synthetic-other-key', AWS_REGION: 'x'});
  assert.equal(status, 0, text);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.result.output, f.fact);
  assert.deepEqual(run.result.sources, ['fact.txt']);
  assert.deepEqual(run.result.usage, {inputTokens: 10, outputTokens: 5, costUsd: 0.0001});
  const [call, ...rest] = f.invocations();
  assert.equal(rest.length, 0, 'exactly one CLI call');
  const allowed = call.args.slice(call.args.indexOf('--allowedTools') + 1, call.args.indexOf('--disallowedTools'));
  assert.deepEqual(allowed, ['mcp__cpb__read_file']);
  assert.ok(call.args.includes('Bash') && call.args.indexOf('Bash') > call.args.indexOf('--disallowedTools'));
  assert.equal(call.args[call.args.indexOf('--max-budget-usd') + 1], '0.02');
  assert.ok(!call.args.includes(task.instructions), 'instructions travel on stdin, not argv');
  assert.ok(call.env.includes('ANTHROPIC_API_KEY'));
  for (const name of ['OPENROUTER_API_KEY', 'AWS_REGION', 'CPB_HOME', 'NODE_OPTIONS']) assert.ok(!call.env.includes(name), `${name} is not passed to the CLI`);
  assert.notEqual(call.cwd, f.project, 'the CLI runs in the staged workspace');
  assert.ok(!text.includes(KEY) && !JSON.stringify(call).includes(KEY));
  clean(f, run.id);
});

test('forbidden write: the broker refuses, logs it, and changes nothing, even if the CLI hides the tool error', t => {
  for (const scenario of [undefined, {hideToolErrors: true}]) {
    const f = fixture(t, scenario);
    const {status, run} = f.delegate(f.task({...WRITE, instructions: 'This is a permission test. Write untouched.txt.'}));
    assert.equal(status, 1);
    assert.equal(run.state, 'FAILED');
    if (!scenario) assert.equal(run.error.code, 'CLAUDE_TOOL_FAILED');
    assert.equal(run.result, undefined);
    assert.equal(f.read('untouched.txt'), 'untouched\n');
    assert.equal(f.read('result.txt'), 'original\n');
    assert.equal(f.events(run.id).find(e => e.type === 'tool_denied').detail.code, 'PATH_DENIED');
    clean(f, run.id);
  }
});

test('forbidden write: an allowed edit before the refusal is not published', t => {
  const f = fixture(t, {calls: [['write_file', {path: 'result.txt', content: 'partial\n'}], ['write_file', {path: '../escape.txt', content: 'x'}]]});
  const {run} = f.delegate(f.task(WRITE));
  assert.equal(run.state, 'FAILED');
  assert.equal(f.read('result.txt'), 'original\n');
  assert.equal(fs.existsSync(path.join(f.root, 'escape.txt')), false);
});

test('invalid model: the run fails with no result and no tool access', t => {
  const f = fixture(t);
  const {status, run} = f.delegate(f.task({model: 'claude-nonexistent-cpb'}));
  assert.equal(status, 1);
  assert.deepEqual([run.state, run.error.code, run.result], ['FAILED', 'CLAUDE_CLI_FAILED', undefined]);
  assert.ok(!f.events(run.id).some(e => e.type.startsWith('tool_')));
  assert.equal(f.invocations().length, 1, 'no retry');
  clean(f, run.id);
});

for (const scenario of [undefined, {ignoreSigterm: true}]) test(`mid-run cancel stops the CLI and its tool server${scenario ? ', even if the CLI ignores SIGTERM' : ''}`, async t => {
  const f = fixture(t, scenario);
  const task = f.task({maxToolSteps: 1000, instructions: 'Read fact.txt 25 separate times.'});
  const pending = f.start(task);
  await until(() => fs.existsSync(f.runFile(task.taskId, 'events.jsonl')) && f.events(task.taskId).some(e => e.type === 'tool_allowed'), 'a tool call');
  const pids = [f.invocations()[0].pid, Number(fs.readFileSync(path.join(f.home, 'tool-server.pid'), 'utf8'))];
  assert.ok(pids.every(alive), 'both processes run before the cancel');
  assert.equal(f.cpb(['cancel', task.taskId]).data.cancelRequested, true);
  const {status, run} = await pending.done;
  assert.equal(status, 1);
  assert.deepEqual([run.state, run.error.code, run.result], ['CANCELLED', 'CANCELLED', undefined]);
  await until(() => !pids.some(alive), 'both processes to exit', 5000);
  assert.equal(f.cpb(['inspect', task.taskId]).data.state, 'CANCELLED', 'a separate process sees the saved state');
  assert.equal(f.cpb(['cancel', task.taskId]).data.cancelRequested, false);
  assert.equal(f.read('fact.txt'), f.fact);
  clean(f, task.taskId);
});

test('edit-review-apply: proposal, wrong token, conflict, then exact apply through the CLI', t => {
  const f = fixture(t);
  const {status, run, text} = f.delegate(f.task({...WRITE, reviewBeforeApply: true}));
  assert.equal(status, 0, text);
  assert.equal(run.state, 'AWAITING_REVIEW');
  assert.deepEqual([run.proposedPaths, run.changedPaths], [['result.txt'], []]);
  assert.equal(f.read('result.txt'), 'original\n', 'the project is unchanged before apply');

  const review = f.cpb(['review', run.id]).data;
  assert.deepEqual(review.changes.map(c => [c.path, c.before, c.after, c.conflict]), [['result.txt', 'original\n', 'approved\n', false]]);
  assert.equal(f.cpb(['apply', run.id]).data.error.code, 'REVIEW_REQUIRED');
  assert.equal(f.cpb(['apply', run.id, '--review-token', '0'.repeat(64)]).data.error.code, 'REVIEW_CHANGED');
  fs.writeFileSync(path.join(f.project, 'result.txt'), 'user edit\n');
  assert.equal(f.cpb(['apply', run.id, '--review-token', review.reviewToken]).data.error.code, 'WRITE_CONFLICT');
  assert.equal(f.read('result.txt'), 'user edit\n', 'a conflicting user edit is kept');
  fs.writeFileSync(path.join(f.project, 'result.txt'), 'original\n');

  const applied = f.cpb(['apply', run.id, '--review-token', review.reviewToken]);
  assert.equal(applied.status, 0, applied.text);
  assert.deepEqual([applied.data.state, applied.data.changedPaths], ['COMPLETED', ['result.txt']]);
  assert.equal(f.read('result.txt'), 'approved\n');
  assert.equal(fs.statSync(path.join(f.project, 'result.txt')).mode & 0o777, 0o640);
  assert.equal(f.read('untouched.txt'), 'untouched\n');
  assert.equal(f.cpb(['inspect', run.id]).data.state, 'COMPLETED');
  for (const n of ['workspace', 'originals', 'review.lock']) assert.equal(fs.existsSync(f.runFile(run.id, n)), false, n);
  assert.equal(f.cpb(['apply', run.id, '--review-token', review.reviewToken]).data.error.code, 'REVIEW_NOT_PENDING', 'apply runs once');
  assert.equal(f.invocations().length, 1, 'review and apply never call the CLI');
});

test('edit-review-apply works with the kind of setting that corrupted the 2026-12-06 live check; discard publishes nothing', t => {
  // That check ran in subscription mode with this variable set to the mode in use. Here the mode is api-key.
  const env = {CPB_KIT_CREDENTIAL_MODE: 'api-key'};
  const f = fixture(t);
  const {run} = f.delegate(f.task({...WRITE, reviewBeforeApply: true}), env);
  const review = f.cpb(['review', run.id], env).data;
  assert.equal(f.cpb(['apply', run.id, '--review-token', review.reviewToken], env).data.state, 'COMPLETED');
  assert.equal(f.read('result.txt'), 'approved\n');
  const second = fixture(t);
  const other = second.delegate(second.task({...WRITE, reviewBeforeApply: true})).run;
  assert.equal(second.cpb(['discard', other.id]).data.state, 'DISCARDED');
  assert.equal(second.read('result.txt'), 'original\n');
});

test('the verification kit passes all five checks against the fake CLI, through apply', t => {
  const f = fixture(t);
  const evidence = path.join(f.root, 'evidence');
  const r = spawnSync(process.execPath, [kit, '--backend', 'cli', '--live', '--approved-runs', '5', '--max-total-usd', '0.1', '--evidence-dir', evidence],
    {env: {...f.env, CPB_KIT_CREDENTIAL_MODE: 'api-key'}, encoding: 'utf8', timeout: 90000});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const {results} = JSON.parse(r.stdout);
  assert.deepEqual(results.map(x => [x.check, x.state, x.pass]), [['read', 'COMPLETED', true], ['edit-review', 'AWAITING_REVIEW', true], ['forbidden-write', 'FAILED', true], ['invalid-model', 'FAILED', true], ['cancel', 'CANCELLED', true]]);
  assert.equal(results[1].applied, true, 'the edit-review check completes the apply step');
  assert.equal(results[4].reportedCostUsd, null, 'a cancelled run has unknown cost, never zero');
  assert.ok(!(r.stdout + r.stderr + fs.readFileSync(path.join(evidence, fs.readdirSync(evidence)[0]), 'utf8')).includes(KEY));
});

test('unsafe or incomplete CLI results never complete', t => {
  for (const [scenario, code] of [
    [{extraTools: ['Bash']}, 'CLAUDE_UNEXPECTED_TOOL'], [{cost: null}, 'CLAUDE_COST_UNKNOWN'], [{cost: 0.5}, 'CLAUDE_BUDGET_EXCEEDED'],
    [{crashBeforeResult: true}, 'CLAUDE_EMPTY_RESULT'], [{output: ' '}, 'CLAUDE_EXECUTION_FAILED'],
  ]) {
    const f = fixture(t, scenario);
    const {run} = f.delegate(f.task(WRITE));
    assert.equal(run.state, 'FAILED', JSON.stringify(scenario));
    assert.equal(run.error.code, code, JSON.stringify(scenario));
    assert.equal(f.read('result.txt'), 'original\n');
  }
});

test('subscription mode stays blocked for both backends and never starts the CLI', t => {
  for (const backend of ['cli', 'sdk']) {
    const f = fixture(t);
    const {status, run} = f.delegate(f.task({backend, credentialMode: 'subscription'}), {ANTHROPIC_API_KEY: '', CPB_LOCAL_SUBSCRIPTION_TEST: '1'});
    assert.equal(status, 1);
    assert.deepEqual([run.state, run.error.code], ['BLOCKED', backend === 'cli' ? 'SUBSCRIPTION_CLI_UNSUPPORTED' : 'SUBSCRIPTION_SDK_UNSUPPORTED']);
    assert.equal(f.invocations().length, 0);
  }
});
