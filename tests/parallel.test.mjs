// Offline checks of parallel delegation under one shared cap. A synthetic
// in-process fetch replaces OpenRouter; no network or paid inference runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {SpendPool} from '../dist/budget.js';
import {delegateBatch, batchTasks} from '../dist/batch.js';
import {Store} from '../dist/store.js';
import {parseTask} from '../dist/schema.js';

const cli = path.resolve('dist/cli.js');
const MODEL = 'test/parallel-model';
const COST = 0.00001;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-parallel-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  for (const name of ['a', 'b', 'c']) {
    fs.writeFileSync(path.join(project, `${name}.txt`), `fact ${name}\n`);
    fs.writeFileSync(path.join(project, `${name}-out.txt`), 'original\n');
  }
  return {root, project, store: new Store(path.join(root, 'state'))};
}

// Task NAME reads NAME.txt, writes NAME-out.txt, then answers with the fact.
function task(f, name, extra = {}) {
  return parseTask({
    version: 1, taskId: randomUUID(), correlationId: randomUUID(), provider: 'openrouter', backend: 'api', model: MODEL,
    instructions: `TASK:${name}`, workspaceRoot: f.project, allowedOperations: ['read_file', 'write_file'],
    readablePaths: [`${name}.txt`], writablePaths: [`${name}-out.txt`], maxRuntimeMs: 10000, maxToolSteps: 4,
    maxSpendUsd: 0, expectedOutput: 'The fact', resultFormat: 'text', networkPolicy: 'provider-only', ...extra,
  });
}

/** Install a scripted provider. behavior(name, body, init) may return a Response to override the script. */
async function withProvider(behavior, action) {
  const original = globalThis.fetch;
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'synthetic-parallel-key';
  const stats = {chat: 0, inFlight: 0, maxInFlight: 0};
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith('/models')) return Response.json({data: [{id: MODEL, supported_parameters: ['tools'], pricing: {prompt: '0.000001', completion: '0.000001', request: '0'}}]});
    if (!url.endsWith('/chat/completions')) throw new Error('Unexpected request blocked');
    const body = JSON.parse(init.body);
    const name = body.messages[1].content.replace('TASK:', '');
    stats.chat++; stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      const custom = await behavior?.(name, body, init);
      if (custom) return custom;
      await new Promise(r => setTimeout(r, 30));
      const tools = body.messages.filter(m => m.role === 'tool');
      const reply = (message, finish) => Response.json({id: `gen-${name}-${tools.length}`, model: MODEL, usage: {prompt_tokens: 10, completion_tokens: 5, cost: COST}, choices: [{finish_reason: finish, message}]});
      const call = (fn, args) => reply({role: 'assistant', content: null, tool_calls: [{id: `c${tools.length}`, type: 'function', function: {name: fn, arguments: JSON.stringify(args)}}]}, 'tool_calls');
      if (tools.length === 0) return call('read_file', {path: `${name}.txt`});
      if (tools.length === 1) return call('write_file', {path: `${name}-out.txt`, content: `done ${tools[0].content}`});
      return reply({role: 'assistant', content: tools[0].content}, 'stop');
    } finally { stats.inFlight--; }
  };
  try { return await action(stats); }
  finally {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key;
  }
}

test('spend pool reserves atomically, settles reported costs and charges unknown costs in full', () => {
  const pool = new SpendPool(0.01);
  const a = pool.reserve(0.006);
  assert.ok(a);
  assert.equal(pool.reserve(0.005), undefined, 'a second reservation cannot exceed the remaining cap');
  const b = pool.reserve(0.004);
  assert.ok(b);
  assert.equal(pool.available(), 0);
  a.settle(0.001);
  a.settle(0.5); // a ticket settles once
  assert.ok(Math.abs(pool.available() - 0.005) < 1e-12);
  b.settle(null);
  assert.ok(Math.abs(pool.committedUsd() - 0.005) < 1e-12, 'unknown cost keeps the full reservation');
  assert.equal(pool.hasUnknownCost(), true);
  assert.ok(Math.abs(pool.reportedUsd() - 0.001) < 1e-12);
  assert.throws(() => new SpendPool(0));
  assert.throws(() => new SpendPool(Infinity));
});

test('independent tasks run concurrently and each reports its own result', async t => {
  const f = fixture(t);
  await withProvider(null, async stats => {
    const tasks = ['a', 'b', 'c'].map(n => task(f, n));
    const batch = await delegateBatch(tasks, 0.5, f.store);
    assert.deepEqual(batch.runs.map(r => r.state), ['COMPLETED', 'COMPLETED', 'COMPLETED']);
    batch.runs.forEach((run, i) => {
      const name = ['a', 'b', 'c'][i];
      assert.equal(run.id, tasks[i].taskId);
      assert.equal(run.result.output, `fact ${name}\n`);
      assert.deepEqual(run.batch, {id: batch.batchId, index: i, size: 3, sharedCapUsd: 0.5});
      assert.equal(fs.readFileSync(path.join(f.project, `${name}-out.txt`), 'utf8'), `done fact ${name}\n`);
      assert.deepEqual(f.store.get(run.id).batch, run.batch, 'batch membership is persisted');
    });
    assert.ok(stats.maxInFlight >= 2, `tasks overlapped (max in flight ${stats.maxInFlight})`);
    assert.ok(stats.maxInFlight <= 2, 'concurrency stays within the two store slots');
    assert.ok(Math.abs(batch.reportedSpendUsd - 9 * COST) < 1e-12);
    assert.ok(Math.abs(batch.committedSpendUsd - 9 * COST) < 1e-12);
  });
});

test('the shared cap blocks a request it cannot cover while the sibling task finishes', async t => {
  const f = fixture(t);
  // Hold task a's first request in flight until the other task has been refused.
  let blocked;
  const refused = new Promise(r => { blocked = r; });
  const waitForRefusal = async () => {
    for (let i = 0; i < 200; i++) {
      if (f.store.list().some(r => r.state === 'BLOCKED')) return blocked();
      await new Promise(r => setTimeout(r, 10));
    }
    blocked();
  };
  await withProvider(async (name, body) => {
    if (body.messages.length === 2 && name === 'a') { waitForRefusal(); await refused; }
  }, async () => {
    // One worst-case request reserves about $0.01, so a $0.012 cap fits one request in flight, not two.
    const tasks = [task(f, 'a'), task(f, 'b')];
    const batch = await delegateBatch(tasks, 0.012, f.store);
    const states = batch.runs.map(r => r.state).sort();
    assert.deepEqual(states, ['BLOCKED', 'COMPLETED']);
    const refusedRun = batch.runs.find(r => r.state === 'BLOCKED');
    assert.equal(refusedRun.error.code, 'BUDGET_EXHAUSTED');
    assert.match(refusedRun.error.message, /Shared spending cap|Remaining budget/);
    assert.ok(batch.committedSpendUsd <= 0.012);
    const other = refusedRun.task.instructions === 'TASK:a' ? 'a' : 'b';
    assert.equal(fs.readFileSync(path.join(f.project, `${other}-out.txt`), 'utf8'), 'original\n', 'refused task changed nothing');
  });
});

test('cancelling one task leaves its siblings and their records intact', async t => {
  const f = fixture(t);
  const tasks = ['a', 'b', 'c'].map(n => task(f, n));
  await withProvider(async (name, body, init) => {
    if (name !== 'a') return;
    // Simulate `cpb cancel RUN_ID` from another terminal while task a's request is in flight.
    setTimeout(() => f.store.cancel(tasks[0].taskId), 20);
    await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), {once: true}));
  }, async () => {
    const batch = await delegateBatch(tasks, 0.5, f.store);
    assert.deepEqual(batch.runs.map(r => r.state), ['CANCELLED', 'COMPLETED', 'COMPLETED']);
    assert.equal(batch.runs[0].error.code, 'CANCELLED');
    assert.equal(fs.readFileSync(path.join(f.project, 'a-out.txt'), 'utf8'), 'original\n');
    for (const name of ['b', 'c']) assert.equal(fs.readFileSync(path.join(f.project, `${name}-out.txt`), 'utf8'), `done fact ${name}\n`);
    for (const run of batch.runs) assert.equal(f.store.get(run.id).state, run.state, 'every record loads and matches');
    assert.equal(batch.reportedSpendUsd, null, 'a cancelled in-flight request has unknown cost, never zero');
    assert.ok(batch.committedSpendUsd > 6 * COST, 'the cancelled request stays charged at its reservation');
  });
});

test('an unknown cost in one task blocks only that task and makes the batch total unknown', async t => {
  const f = fixture(t);
  await withProvider(async name => {
    if (name === 'b') return Response.json({id: 'gen-b', model: MODEL, usage: {prompt_tokens: 1, completion_tokens: 1}, choices: [{finish_reason: 'stop', message: {role: 'assistant', content: 'no cost'}}]});
  }, async () => {
    const batch = await delegateBatch([task(f, 'a'), task(f, 'b')], 0.5, f.store);
    assert.deepEqual(batch.runs.map(r => r.state), ['COMPLETED', 'BLOCKED']);
    assert.equal(batch.runs[1].error.code, 'UNKNOWN_COST');
    assert.equal(batch.reportedSpendUsd, null);
  });
});

test('batches refuse shared write targets, cross reads, bad sizes and bad caps before any state', t => {
  const f = fixture(t);
  const conflict = [task(f, 'a'), task(f, 'b', {writablePaths: ['a-out.txt']})];
  assert.throws(() => batchTasks(conflict, 0.1), /BATCH_PATH_CONFLICT|both write/);
  const crossRead = [task(f, 'a'), task(f, 'b', {readablePaths: ['b.txt', 'a-out.txt']})];
  assert.throws(() => batchTasks(crossRead, 0.1), /reads a-out.txt/);
  const otherCase = [task(f, 'a'), task(f, 'b', {writablePaths: ['A-Out.txt']})];
  assert.throws(() => batchTasks(otherCase, 0.1), /both write A-Out.txt/);
  const otherCaseRead = [task(f, 'a'), task(f, 'b', {readablePaths: ['b.txt', 'A-OUT.txt']})];
  assert.throws(() => batchTasks(otherCaseRead, 0.1), /reads A-OUT.txt/);
  const otherUnicode = [task(f, 'a', {writablePaths: ['caf\u00e9.txt']}), task(f, 'b', {writablePaths: ['cafe\u0301.txt']})];
  assert.throws(() => batchTasks(otherUnicode, 0.1), /both write/);
  assert.throws(() => batchTasks([task(f, 'a')], 0.1), /2 to 8/);
  assert.throws(() => batchTasks(Array.from({length: 9}, () => task(f, 'a', {writablePaths: [], allowedOperations: ['read_file']})), 0.1), /2 to 8/);
  for (const cap of [0, -1, NaN, Infinity, 1001]) assert.throws(() => batchTasks([task(f, 'a'), task(f, 'b')], cap), /Shared cap/);
  const same = task(f, 'a');
  assert.throws(() => batchTasks([same, {...same, writablePaths: [], allowedOperations: ['read_file']}], 0.1), /own task ID/);
  assert.equal(fs.existsSync(path.join(f.root, 'state', 'runs')) && fs.readdirSync(path.join(f.root, 'state', 'runs')).length, 0);
});

function preloadFor(f) {
  const file = path.join(f.root, 'provider.cjs');
  fs.writeFileSync(file, `process.env.OPENROUTER_API_KEY='synthetic-parallel-key';
globalThis.fetch=async(input,init={})=>{
  const url=String(input);
  if(url.endsWith('/models'))return Response.json({data:[{id:'${MODEL}',supported_parameters:['tools'],pricing:{prompt:'0.000001',completion:'0.000001',request:'0'}}]});
  if(!url.endsWith('/chat/completions'))throw new Error('blocked');
  const body=JSON.parse(init.body);const n=body.messages.filter(m=>m.role==='tool').length;
  const reply=(message,finish)=>Response.json({id:'g',model:'${MODEL}',usage:{prompt_tokens:1,completion_tokens:1,cost:${COST}},choices:[{finish_reason:finish,message}]});
  if(n===0)return reply({role:'assistant',content:null,tool_calls:[{id:'c',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:body.messages[1].content.split(' ')[1]})}}]},'tool_calls');
  return reply({role:'assistant',content:body.messages[2].tool_calls?body.messages[3].content:'?'},'stop');
};`);
  return file;
}

test('MCP cpb_run_parallel returns one validated run per task and refuses missing consent', async t => {
  const f = fixture(t);
  const env = {PATH: process.env.PATH, CPB_HOME: path.join(f.root, 'mcp-state')};
  const client = new Client({name: 'parallel-test', version: '1'});
  await client.connect(new StdioClientTransport({command: process.execPath, args: ['--require', preloadFor(f), cli, 'mcp'], env, stderr: 'pipe'}));
  t.after(() => client.close());
  const {tools} = await client.listTools();
  const tool = tools.find(x => x.name === 'cpb_run_parallel');
  assert.ok(tool?.outputSchema, 'parallel tool declares its output');
  for (const [name, schema] of Object.entries(tool.inputSchema.properties)) assert.ok(schema.description, `cpb_run_parallel.${name} is described`);
  const items = ['a', 'b'].map(n => ({directory: f.project, instructions: `Read ${n}.txt`, readablePaths: [`${n}.txt`], model: MODEL}));
  const refused = await client.callTool({name: 'cpb_run_parallel', arguments: {tasks: items, maxSpendUsd: 0.02}});
  assert.equal(refused.isError, true);
  assert.equal(fs.existsSync(env.CPB_HOME), false);
  const result = await client.callTool({name: 'cpb_run_parallel', arguments: {tasks: items, maxSpendUsd: 0.02, userApprovedSpend: true}});
  assert.equal(result.isError, false, JSON.stringify(result));
  const batch = result.structuredContent;
  assert.deepEqual(batch.runs.map(r => [r.state, r.result.output, r.task.maxSpendUsd]), [['COMPLETED', 'fact a\n', 0.02], ['COMPLETED', 'fact b\n', 0.02]]);
  assert.equal(batch.sharedCapUsd, 0.02);
  assert.match(result.content[1].text, /2 of 2 tasks succeeded/);
  assert.match(result.content[1].text, /Task 2:\nState: COMPLETED/);
  const conflict = await client.callTool({name: 'cpb_run_parallel', arguments: {tasks: items.map(i => ({...i, writablePaths: ['a-out.txt']})), maxSpendUsd: 0.02, userApprovedSpend: true}});
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.error.code, 'BATCH_PATH_CONFLICT');
});

test('CLI run-parallel requires consent and reports each task', t => {
  const f = fixture(t);
  const files = ['a', 'b'].map(n => {
    const file = path.join(f.root, `${n}.json`);
    fs.writeFileSync(file, JSON.stringify({...task(f, n, {writablePaths: [], allowedOperations: ['read_file']}), instructions: `Read ${n}.txt`}));
    return file;
  });
  const env = {PATH: process.env.PATH, CPB_HOME: path.join(f.root, 'cli-state')};
  const run = args => spawnSync(process.execPath, ['--require', preloadFor(f), cli, 'run-parallel', ...files.flatMap(x => ['--task', x]), ...args], {env, encoding: 'utf8', timeout: 20000});
  const refused = run(['--max-spend', '0.02', '--json']);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error.code, 'SPEND_CONSENT_REQUIRED');
  const ok = run(['--max-spend', '0.02', '--consent-spend', '--json']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const batch = JSON.parse(ok.stdout);
  assert.deepEqual(batch.runs.map(r => r.result.output), ['fact a\n', 'fact b\n']);
  const human = run(['--max-spend', '0.02', '--consent-spend']);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /2 of 2 tasks succeeded/);
});
