// Real processes are killed or signalled at chosen points; a new process then inspects what survived. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = path.resolve('dist/cli.js');
const preload = path.resolve('tests/fixtures/fake-openrouter.cjs');
const TERMINAL = ['COMPLETED', 'AWAITING_REVIEW', 'FAILED', 'CANCELLED', 'BLOCKED', 'TIMED_OUT', 'DISCARDED'];
async function until(check, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = check(); if (v) return v; await new Promise(r => setTimeout(r, 10)); }
  assert.fail(`timed out waiting for ${what}`);
}
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-crash-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = path.join(root, 'project'), state = path.join(root, 'state'), log = path.join(root, 'requests.log');
  fs.mkdirSync(project);
  const names = ['a.txt', 'b.txt'];
  const reset = () => names.forEach(n => fs.writeFileSync(path.join(project, n), `old ${n}\n`));
  reset();
  const env = scenario => ({PATH: process.env.PATH, HOME: root, CPB_HOME: state, NODE_NO_WARNINGS: '1', CPB_FAKE: JSON.stringify({log, ...scenario})});
  const save = task => { const file = path.join(root, `${task.taskId}.json`); fs.writeFileSync(file, JSON.stringify(task)); return file; };
  const f = {
    root, project, state, names, reset, env,
    task: (files = names, patch = {}) => ({version: 1, taskId: randomUUID(), correlationId: 'crash', provider: 'openrouter', backend: 'api', model: 'test/model', instructions: `Write ${files.join(' ')}`,
      workspaceRoot: project, allowedOperations: ['write_file'], readablePaths: [], writablePaths: files, maxRuntimeMs: 30000, maxToolSteps: 6, maxSpendUsd: 0.05, expectedOutput: 'done', resultFormat: 'text', networkPolicy: 'provider-only', ...patch}),
    args: task => ['--require', preload, cli, 'delegate', '--provider', 'openrouter', '--model', task.model, '--task-file', save(task), '--json'],
    batchArgs: tasks => ['--require', preload, cli, 'run-parallel', ...tasks.flatMap(x => ['--task', save(x)]), '--max-spend', '0.2', '--consent-spend', '--json'],
    sync: (args, scenario) => spawnSync(process.execPath, args, {env: env(scenario), encoding: 'utf8', timeout: 45000}),
    start: (args, scenario) => { const child = spawn(process.execPath, args, {env: env(scenario)}); let out = ''; child.stdout.on('data', d => { out += d; }); t.after(() => child.kill('SIGKILL')); return {child, done: new Promise(r => child.on('close', (code, signal) => r({code, signal, out})))}; },
    cpb: (...a) => { const r = spawnSync(process.execPath, [cli, ...a, '--json'], {env: env({}), encoding: 'utf8', timeout: 20000}); assert.ok(r.stdout, r.stderr); return JSON.parse(r.stdout); },
    log: kind => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith(kind + ' ')).length : 0),
    read: n => fs.readFileSync(path.join(project, n), 'utf8'),
    dir: id => path.join(state, 'runs', id),
    slots: () => { const db = new DatabaseSync(path.join(state, 'scheduler.sqlite')); try { return db.prepare('SELECT COUNT(*) n FROM slots').get().n; } finally { db.close(); } },
  };
  return f;
}
/** Check what a new process reports against the bytes that are really in the project. */
function assertTruthful(f, id, label) {
  const run = f.cpb('inspect', id);
  assert.ok(TERMINAL.includes(run.state), `${label}: ${JSON.stringify(run.error ?? run.state)}`);
  const published = f.names.filter(n => f.read(n) === `new ${n}\n`);
  for (const n of f.names) assert.ok([`old ${n}\n`, `new ${n}\n`].includes(f.read(n)), `${label}: ${n} is never torn`);
  if (run.state === 'COMPLETED') assert.deepEqual([published, run.changedPaths], [f.names, f.names], label);
  if (run.state === 'AWAITING_REVIEW') assert.deepEqual(published, [], label);
  if (run.state === 'FAILED') {
    assert.equal(run.error.code, 'OWNER_LOST', label);
    const recovery = f.cpb('recovery', id);
    if (published.length) assert.ok(recovery.files, `${label}: a changed project always has a journal`);
    for (const file of recovery.files ?? []) {
      assert.equal(file.observed, published.includes(file.path) ? 'published' : 'original', label);
      assert.equal(file.backupValid, true, `${label}: originals can restore ${file.path}`);
      assert.equal(fs.readFileSync(file.backup, 'utf8'), `old ${file.path}\n`);
    }
  }
  assert.equal(fs.existsSync(path.join(f.dir(id), 'capability.json')), false, `${label}: raw instructions do not outlive the run`);
  return run;
}

test('a kill before any file rename during a run leaves truthful state, and the store keeps working', t => {
  const f = fixture(t);
  const seen = new Set();
  let point = 1;
  for (; point < 60; point++) {
    f.reset();
    const task = f.task();
    const r = f.sync(f.args(task), {killAtRename: point});
    if (r.signal !== 'SIGKILL') { assert.equal(JSON.parse(r.stdout).state, 'COMPLETED'); break; }
    // The first two renames create the record. A kill there leaves no run at all, and listing still works.
    if (point <= 2) { assert.equal(fs.existsSync(f.dir(task.taskId)), false); assert.deepEqual(f.cpb('runs'), []); continue; }
    seen.add(assertTruthful(f, task.taskId, `kill ${point}`).state);
  }
  assert.ok(point > 8 && point < 60, `the sweep reached the end of the run (${point})`);
  assert.ok(seen.has('FAILED') && seen.has('COMPLETED'), [...seen].join());
  assert.equal(f.slots(), 0, 'slots of dead owners are reclaimed');
  assert.equal(f.cpb('runs').length, point - 2);
});

test('a kill before any file rename during apply never reports a partial apply as complete or applies twice', t => {
  const f = fixture(t);
  const seen = new Set();
  let point = 1;
  for (; point < 30; point++) {
    f.reset();
    const task = f.task(f.names, {reviewBeforeApply: true});
    assert.equal(JSON.parse(f.sync(f.args(task), {}).stdout).state, 'AWAITING_REVIEW');
    const {reviewToken} = f.cpb('review', task.taskId);
    const r = f.sync(['--require', preload, cli, 'apply', task.taskId, '--review-token', reviewToken, '--json'], {killAtRename: point});
    if (r.signal !== 'SIGKILL') { assert.equal(JSON.parse(r.stdout).state, 'COMPLETED'); break; }
    const run = assertTruthful(f, task.taskId, `apply kill ${point}`);
    seen.add(run.state);
    const before = f.names.map(f.read);
    const again = f.cpb('apply', task.taskId, '--review-token', reviewToken);
    assert.ok(['REVIEW_LOCKED', 'REVIEW_NOT_PENDING'].includes(again.error.code), `apply kill ${point}: ${again.error.code}`);
    assert.deepEqual(f.names.map(f.read), before, 'a second apply changes nothing');
    if (run.state === 'AWAITING_REVIEW') {
      // OPERATIONS.md: with no journal, a user may remove the stale lock and review again.
      assert.equal(fs.existsSync(path.join(f.dir(task.taskId), 'publication.json')), false);
      fs.unlinkSync(path.join(f.dir(task.taskId), 'review.lock'));
      assert.equal(f.cpb('apply', task.taskId, '--review-token', f.cpb('review', task.taskId).reviewToken).state, 'COMPLETED');
    }
  }
  assert.ok(point > 5 && point < 30, `the sweep reached the end of apply (${point})`);
  assert.ok(seen.has('AWAITING_REVIEW') && seen.has('FAILED'), [...seen].join());
});

test('a kill during the cost lookup keeps the finished outcome, with actual cost unknown', async t => {
  for (const review of [false, true]) {
    const f = fixture(t), task = f.task(f.names, review ? {reviewBeforeApply: true} : {});
    const p = f.start(f.args(task), {lookup: 'hang'});
    await until(() => f.log('lookup'), 'the lookup');
    p.child.kill('SIGKILL');
    assert.equal((await p.done).signal, 'SIGKILL');
    const run = assertTruthful(f, task.taskId, `review=${review}`);
    assert.equal(run.state, review ? 'AWAITING_REVIEW' : 'COMPLETED');
    assert.equal(run.result.output, 'done');
    assert.deepEqual([run.costCheck.reportedUsd, run.costCheck.actualUsd, run.costCheck.status], [0.003, null, 'unknown']);
    if (review) assert.equal(f.cpb('apply', task.taskId, '--review-token', f.cpb('review', task.taskId).reviewToken).state, 'COMPLETED');
  }
});

test('a decision made during the cost lookup is not overwritten when the lookup ends', async t => {
  const f = fixture(t), task = f.task(f.names, {reviewBeforeApply: true});
  const decided = path.join(f.root, 'decided');
  const p = f.start(f.args(task), {lookup: {until: decided}});
  await until(() => f.log('lookup'), 'the lookup');
  assert.equal(f.cpb('apply', task.taskId, '--review-token', f.cpb('review', task.taskId).reviewToken).state, 'COMPLETED');
  assert.equal(p.child.exitCode, null, 'the lookup is still open when the decision is saved');
  fs.writeFileSync(decided, '');
  assert.equal((await p.done).code, 0);
  const run = f.cpb('inspect', task.taskId);
  assert.equal(run.state, 'COMPLETED');
  assert.deepEqual(run.changedPaths, f.names);
  assert.equal(run.costCheck.actualUsd, null);
});

for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} during a batch cancels every task and starts no further paid request`, async t => {
  const f = fixture(t), tasks = Array.from({length: 6}, (_, i) => f.task([`${i}.txt`]));
  const p = f.start(f.batchArgs(tasks), {hang: true});
  await until(() => f.log('chat') === 2, 'two requests in flight');
  p.child.kill(signal);
  const {code, out} = await p.done;
  assert.equal(code, 1);
  const batch = JSON.parse(out);
  assert.deepEqual(batch.runs.map(r => r.state), Array(6).fill('CANCELLED'));
  assert.equal(f.log('chat'), 2, 'queued tasks never reach the provider');
  assert.deepEqual([batch.reportedSpendUsd, batch.actualSpendUsd], [null, null]);
  // run-parallel gives every task a new ID, so use the reported ones.
  for (const r of batch.runs) assert.equal(f.cpb('inspect', r.id).state, 'CANCELLED');
  assert.equal(f.slots(), 0);
});

test('closing the MCP client during a batch starts no further paid request and leaves no active run', async t => {
  const f = fixture(t);
  const client = new Client({name: 'crash', version: '1'});
  const transport = new StdioClientTransport({command: process.execPath, args: ['--require', preload, cli, 'mcp'], env: f.env({hang: true}), stderr: 'ignore'});
  await client.connect(transport);
  const tasks = Array.from({length: 5}, (_, i) => ({directory: f.project, instructions: `Write ${i}.txt`, writablePaths: [`${i}.txt`], model: 'test/model'}));
  const call = client.callTool({name: 'cpb_run_parallel', arguments: {tasks, maxSpendUsd: 0.2, userApprovedSpend: true}}).catch(e => e);
  await until(() => f.log('chat') === 2, 'two requests in flight');
  const pid = transport.pid;
  await client.close();
  await call;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the server to exit');
  assert.equal(f.log('chat'), 2);
  for (const run of f.cpb('runs')) assert.ok(TERMINAL.includes(run.state), run.state);
});

test('a killed batch keeps finished tasks, marks active ones lost, and frees its slots for the next batch', async t => {
  const f = fixture(t), tasks = Array.from({length: 6}, (_, i) => f.task([`${i}.txt`]));
  const p = f.start(f.batchArgs(tasks), {delay: 150});
  const runsDir = path.join(f.state, 'runs');
  const states = () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []).map(id => JSON.parse(fs.readFileSync(path.join(runsDir, id, 'run.json'), 'utf8')).state);
  await until(() => states().includes('COMPLETED') && states().includes('RUNNING'), 'a finished and an active task');
  p.child.kill('SIGKILL');
  await p.done;
  const runs = f.cpb('runs');
  assert.ok(runs.length < 6, 'unstarted tasks have no record');
  for (const run of runs) {
    assert.ok(run.state === 'COMPLETED' || (run.state === 'FAILED' && run.error.code === 'OWNER_LOST'), run.state);
    const name = run.task.writablePaths[0];
    assert.equal(fs.existsSync(path.join(f.project, name)), run.state === 'COMPLETED', name);
  }
  const next = JSON.parse(f.sync(f.batchArgs([f.task(['x.txt']), f.task(['y.txt'])]), {}).stdout);
  assert.deepEqual(next.runs.map(r => r.state), ['COMPLETED', 'COMPLETED']);
  assert.equal(f.slots(), 0);
});

test('three batch processes sharing one store never exceed two active tasks', async t => {
  const f = fixture(t);
  const batches = Array.from({length: 3}, (_, b) => Array.from({length: 3}, (_, i) => f.task([`${b}${i}.txt`])));
  const results = await Promise.all(batches.map(b => f.start(f.batchArgs(b), {delay: 40}).done));
  for (const r of results) assert.deepEqual(JSON.parse(r.out).runs.map(x => x.state), Array(3).fill('COMPLETED'));
  const events = fs.readFileSync(path.join(f.root, 'requests.log'), 'utf8').trim().split('\n').map(l => l.split(' ')).filter(([k]) => k !== 'lookup').sort((a, b) => a[1] - b[1] || (a[0] === 'answered' ? -1 : 1));
  let active = 0, most = 0;
  for (const [kind] of events) most = Math.max(most, active += kind === 'chat' ? 1 : -1);
  assert.equal(most, 2);
  assert.equal(f.cpb('runs').length, 9);
  assert.equal(f.slots(), 0);
});
