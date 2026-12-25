// The Claude live-verification script must never start inference without an
// exact approval. These checks run it with no real credential and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const script = path.resolve('scripts/claude-live-verify.mjs');

function run(args, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-claude-verify-test-'));
  const guard = path.join(root, 'no-network.mjs');
  fs.writeFileSync(guard, "globalThis.fetch=async()=>{throw new Error('NETWORK_DISABLED');};\n");
  try {
    // PATH holds only a link to node. The folder that holds node can also hold a real claude CLI.
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const env = {PATH: bin, HOME: root, TMPDIR: root, NODE_OPTIONS: `--import=${guard}`, ...extraEnv};
    const r = spawnSync(process.execPath, [script, ...args], {env, encoding: 'utf8', timeout: 60000});
    return {status: r.status, data: JSON.parse(r.stdout), stderr: r.stderr};
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
}

test('dry run is the default, plans exact runs and a ceiling, and performs no inference', () => {
  const r = run(['--backend', 'sdk', '--checks', 'read,edit-review']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.data.mode, 'dry-run');
  assert.equal(r.data.inferencePerformed, false);
  assert.equal(r.data.plannedRuns, 2);
  assert.equal(r.data.totalCeilingUsd, 0.04);
  assert.equal(r.data.model, 'claude-haiku-5-5');
  assert.equal(r.data.credential, 'MISSING_CREDENTIAL');
  assert.ok(r.data.offlineChecks.every(c => c.pass), JSON.stringify(r.data.offlineChecks));
  assert.match(r.data.next, /--live --approved-runs 2 --max-total-usd 0\.04/);
});

test('subscription routes are asserted blocked for both backends', () => {
  const r = run([]);
  const names = Object.fromEntries(r.data.offlineChecks.map(c => [c.name, c]));
  assert.equal(names['sdk.subscriptionBlocked'].pass, true);
  assert.equal(names['cli.subscriptionBlocked'].pass, true);
});

test('paid mode refuses before any run without an exact approval, ceiling, key and CLI', () => {
  const key = {ANTHROPIC_API_KEY: 'synthetic-not-a-real-key'};
  const cases = [
    [['--live'], {}, 'APPROVAL_MISMATCH'],
    [['--live', '--approved-runs', '9', '--max-total-usd', '0.1'], key, 'APPROVAL_MISMATCH'],
    [['--live', '--approved-runs', '10'], key, 'CEILING_REQUIRED'],
    [['--live', '--approved-runs', '10', '--max-total-usd', '0.1'], {}, 'CREDENTIAL_NOT_READY'],
    [['--live', '--backend', 'cli', '--approved-runs', '5', '--max-total-usd', '0.1'], key, 'CLI_MISSING'],
    [['--live', '--approved-runs', '10', '--max-total-usd', '0.1'], {...key, CLAUDE_CODE_OAUTH_TOKEN: 'x'}, 'CREDENTIAL_NOT_READY'],
    [['--per-run-usd', '0'], {}, 'INVALID_SPEND'],
    [['--max-total-usd', '50'], {}, 'INVALID_SPEND'],
    [['--checks', 'read,bogus'], {}, 'INVALID_CHECKS'],
  ];
  for (const [args, env, code] of cases) {
    const r = run(args, env);
    assert.equal(r.status, 1, `${args.join(' ')}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.error.code, code, args.join(' '));
    assert.equal(r.data.inferencePerformed, false);
  }
});
