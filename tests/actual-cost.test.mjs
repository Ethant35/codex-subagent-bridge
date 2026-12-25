// Offline checks of the OpenRouter actual-cost lookup. Synthetic fetch only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {checkActualCost} from '../dist/providers/openrouter-cost.js';
import {delegate} from '../dist/runner.js';
import {delegateBatch} from '../dist/batch.js';
import {Store} from '../dist/store.js';
import {parseTask} from '../dist/schema.js';
import {runSummary, batchSummary} from '../dist/mcp.js';
import {applyChanges, discardChanges, reviewChanges} from '../dist/review.js';
import {humanOutput} from '../dist/guided.js';
import {diagnostics} from '../dist/local-commands.js';

const KEY = 'synthetic-cost-key';
const fast = {retryDelaysMs: [1, 1, 1, 1]};

async function withFetch(handler, action) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => { calls.push({url: String(input), init}); return handler(String(input), init, calls.length); };
  try { return await action(calls); } finally { globalThis.fetch = original; }
}
const generation = (id, total_cost) => Response.json({data: {id, total_cost, usage: total_cost}});

test('lookup uses the documented endpoint, bearer key and retries a lagging 404', async () => {
  await withFetch((url, init, n) => (n === 1 ? new Response('not yet', {status: 404}) : generation('gen-abc-1', 0.0002)), async calls => {
    const check = await checkActualCost([{id: 'gen-abc-1', reportedUsd: 0.0002}], KEY, fast);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/generation?id=gen-abc-1');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(calls[0].init.redirect, 'error');
    assert.deepEqual({reported: check.reportedUsd, actual: check.actualUsd, status: check.status}, {reported: 0.0002, actual: 0.0002, status: 'matched'});
    assert.equal(check.generations[0].lookup, 'ok');
  });
});

test('actual cost is summed per request and a difference is reported, not hidden', async () => {
  await withFetch(url => generation(new URL(url).searchParams.get('id'), url.endsWith('-1') ? 0.001 : 0.003), async () => {
    const check = await checkActualCost([{id: 'gen-x-1', reportedUsd: 0.001}, {id: 'gen-x-2', reportedUsd: 0.002}], KEY, fast);
    assert.equal(check.reportedUsd, 0.003);
    assert.equal(check.actualUsd, 0.004);
    assert.equal(check.status, 'differs');
  });
});

test('a zero actual cost is kept as zero, distinct from unknown', async () => {
  await withFetch(() => generation('gen-free-1', 0), async () => {
    const check = await checkActualCost([{id: 'gen-free-1', reportedUsd: 0}], KEY, fast);
    assert.equal(check.actualUsd, 0);
    assert.equal(check.status, 'matched');
  });
});

test('every failed lookup is unknown, never zero', async () => {
  const cases = [
    ['auth failure is not retried', () => new Response('no', {status: 401}), 1],
    ['persistent 404 gives up after bounded retries', () => new Response('no', {status: 404}), 5],
    ['malformed JSON', () => new Response('{', {status: 200}), 1],
    ['missing total_cost', () => Response.json({data: {id: 'gen-f-1'}}), 1],
    ['negative total_cost', () => generation('gen-f-1', -1), 1],
    ['string total_cost', () => generation('gen-f-1', '0.001'), 1],
    ['response for another generation', () => generation('gen-other-1', 0.001), 1],
    ['connection failure', () => { throw new TypeError('fetch failed'); }, 1],
  ];
  for (const [name, reply, expectedCalls] of cases) {
    await withFetch(reply, async calls => {
      const check = await checkActualCost([{id: 'gen-f-1', reportedUsd: 0.001}], KEY, fast);
      assert.equal(check.actualUsd, null, name);
      assert.equal(check.status, 'unknown', name);
      assert.equal(check.generations[0].lookup, 'failed', name);
      assert.equal(calls.length, expectedCalls, name);
    });
  }
});

test('missing or unsafe generation IDs and a missing key make no request', async () => {
  await withFetch(() => { throw new Error('must not be called'); }, async calls => {
    for (const [charges, key] of [[[{id: null, reportedUsd: 0.001}], KEY], [[{id: 'gen-a&id=gen-b', reportedUsd: 0.001}], KEY], [[{id: '../x', reportedUsd: 0.001}], KEY], [[{id: 'gen-ok-1', reportedUsd: 0.001}], undefined]]) {
      const check = await checkActualCost(charges, key, fast);
      assert.equal(check.actualUsd, null);
      assert.equal(check.generations[0].lookup, 'no-id');
    }
    assert.equal(calls.length, 0);
  });
});

test('the lookup deadline bounds a hanging endpoint', async () => {
  await withFetch((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))), async () => {
    const started = Date.now();
    const check = await checkActualCost([{id: 'gen-slow-1', reportedUsd: 0.001}], KEY, {timeoutMs: 100, retryDelaysMs: [1]});
    assert.ok(Date.now() - started < 2000);
    assert.equal(check.actualUsd, null);
  });
});

test('the default deadline and retry schedule end a lookup, checked on a mocked clock', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  await withFetch((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))), async () => {
    let check;
    const pending = checkActualCost([{id: 'gen-hung-1', reportedUsd: 0.001}], KEY).then(c => { check = c; });
    await settle(); t.mock.timers.tick(9999); await settle();
    assert.equal(check, undefined, 'the lookup may use the whole 10 s');
    t.mock.timers.tick(1); await settle();
    assert.equal(check?.actualUsd, null, 'a hung lookup ends at 10 s');
    await pending;
  });
  await withFetch(() => new Response('', {status: 500}), async calls => {
    let check;
    const pending = checkActualCost([{id: 'gen-down-1', reportedUsd: 0.001}], KEY).then(c => { check = c; });
    for (const wait of [500, 1000, 2000, 3000]) { await settle(); t.mock.timers.tick(wait); }
    await settle();
    assert.deepEqual([calls.length, check?.status], [5, 'unknown'], 'one request and four retries, then unknown');
    await pending;
  });
});

// --- Runner integration -----------------------------------------------------

const MODEL = 'test/cost-model';
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-cost-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.txt'), 'fact a\n');
  fs.writeFileSync(path.join(project, 'b.txt'), 'fact b\n');
  return {project, store: new Store(path.join(root, 'state'))};
}
const task = (f, name) => parseTask({version: 1, taskId: randomUUID(), correlationId: randomUUID(), provider: 'openrouter', backend: 'api', model: MODEL, instructions: `Answer ${name}`, workspaceRoot: f.project, allowedOperations: ['read_file'], readablePaths: [`${name}.txt`], writablePaths: [], maxRuntimeMs: 10000, maxToolSteps: 2, maxSpendUsd: 0.05, expectedOutput: 'x', resultFormat: 'text', networkPolicy: 'provider-only'});

/** One-turn provider whose generation endpoint answers with actual(name), or {status} for an HTTP error. */
function provider(actual) {
  return url => {
    if (url.endsWith('/models')) return Response.json({data: [{id: MODEL, supported_parameters: ['tools'], pricing: {prompt: '0.000001', completion: '0.000001', request: '0'}}]});
    if (url.startsWith('https://openrouter.ai/api/v1/generation?id=')) {
      const id = new URL(url).searchParams.get('id');
      const value = actual(id.split('-')[1]);
      return typeof value === 'number' ? generation(id, value) : new Response('x', {status: value.status});
    }
    return null;
  };
}
async function withProvider(actual, action) {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = KEY;
  const route = provider(actual);
  try {
    return await withFetch((url, init) => {
      const routed = route(url);
      if (routed) return routed;
      const name = JSON.parse(init.body).messages[1].content.split(' ')[1];
      return Response.json({id: `gen-${name}-0`, model: MODEL, usage: {prompt_tokens: 3, completion_tokens: 2, cost: 0.00001}, choices: [{finish_reason: 'stop', message: {role: 'assistant', content: `answer ${name}`}}]});
    }, action);
  } finally { if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key; }
}

test('a completed run stores and shows actual cost next to reported cost', async t => {
  const f = fixture(t);
  await withProvider(() => 0.000012, async () => {
    const run = await delegate(task(f, 'a'), f.store);
    assert.equal(run.state, 'COMPLETED');
    assert.equal(run.costCheck.reportedUsd, 0.00001);
    assert.equal(run.costCheck.actualUsd, 0.000012);
    assert.equal(run.costCheck.status, 'differs');
    assert.deepEqual(f.store.get(run.id).costCheck, run.costCheck, 'cost check is persisted');
    assert.match(runSummary(run), /Reported cost: \$0\.00001\. Actual cost \(OpenRouter generation lookup\): \$0\.000012 \(differs\)/);
    assert.match(humanOutput(run), /Actual cost \(OpenRouter generation lookup\): 0\.000012 USD \(differs\)/);
    assert.deepEqual(diagnostics(f.store, run.id).run.costCheck, {status: 'differs', reportedUsd: 0.00001, actualUsd: 0.000012});
  });
});

test('a failed lookup shows unknown and never changes the run outcome', async t => {
  const f = fixture(t);
  await withProvider(() => ({status: 401}), async () => {
    const run = await delegate(task(f, 'a'), f.store);
    assert.equal(run.state, 'COMPLETED');
    assert.equal(run.costCheck.actualUsd, null);
    assert.match(runSummary(run), /Actual cost \(OpenRouter generation lookup\): unknown \(unknown\)/);
    assert.doesNotMatch(runSummary(run), /Actual cost[^\n]*\$0[^.]/);
    assert.match(humanOutput(run), /Actual cost \(OpenRouter generation lookup\): unknown USD/);
  });
});

test('runs that send no request carry no cost check', async t => {
  const f = fixture(t);
  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    const run = await delegate(task(f, 'a'), f.store);
    assert.equal(run.state, 'BLOCKED');
    assert.equal(run.costCheck, undefined);
  } finally { if (key !== undefined) process.env.OPENROUTER_API_KEY = key; }
});

test('batch actual spend sums each task and becomes unknown if any lookup fails', async t => {
  const f = fixture(t);
  await withProvider(name => 0.00002, async () => {
    const batch = await delegateBatch([task(f, 'a'), task(f, 'b')], 0.05, f.store);
    assert.equal(batch.actualSpendUsd, 0.00004);
    assert.match(batchSummary(batch), /Actual spend \(OpenRouter generation lookup\): \$0\.00004/);
  });
  await withProvider(name => (name === 'b' ? {status: 401} : 0.00002), async () => {
    const batch = await delegateBatch([task(f, 'a'), task(f, 'b')], 0.05, f.store);
    assert.equal(batch.actualSpendUsd, null);
    assert.equal(batch.runs[0].costCheck.actualUsd, 0.00002, 'the other task still reports its own actual cost');
    assert.match(batchSummary(batch), /Actual spend \(OpenRouter generation lookup\): unknown/);
  });
});

test('one lookup failure among many requests makes only the total unknown', async () => {
  const charges = Array.from({length: 12}, (_, i) => ({id: `gen-m-${i}`, reportedUsd: 0.001}));
  await withFetch(url => (url.endsWith('-7') ? new Response('', {status: 403}) : generation(new URL(url).searchParams.get('id'), 0.001)), async calls => {
    const check = await checkActualCost(charges, KEY, fast);
    assert.equal(calls.length, 12);
    assert.deepEqual([check.actualUsd, check.status], [null, 'unknown']);
    assert.deepEqual(check.generations.map(g => g.lookup), charges.map((_, i) => (i === 7 ? 'failed' : 'ok')));
  });
});

test('a deadline that ends partway keeps the finished lookups and an unknown total', async () => {
  const hang = init => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await withFetch((url, init) => (url.endsWith('-0') ? generation('gen-d-0', 0.001) : hang(init)), async calls => {
    const check = await checkActualCost([0, 1, 2].map(i => ({id: `gen-d-${i}`, reportedUsd: 0.001})), KEY, {timeoutMs: 100, retryDelaysMs: [1]});
    assert.equal(calls.length, 2, 'no lookup starts after the deadline');
    assert.deepEqual(check.generations.map(g => g.actualUsd), [0.001, null, null]);
    assert.equal(check.actualUsd, null);
  });
});

test('two requests with one generation ID make the total unknown, not double', async () => {
  await withFetch(() => generation('gen-dup-1', 0.001), async calls => {
    const check = await checkActualCost([{id: 'gen-dup-1', reportedUsd: 0.001}, {id: 'gen-dup-1', reportedUsd: 0.001}], KEY, fast);
    assert.equal(calls.length, 1);
    assert.deepEqual([check.actualUsd, check.status], [null, 'unknown']);
  });
});

test('a task that spends money and then fails to finalize makes the batch actual cost unknown', async t => {
  const f = fixture(t);
  await withProvider(() => 0.00001, async () => {
    const bad = task(f, 'a'), event = f.store.event.bind(f.store);
    f.store.event = (id, type, detail) => { if (id === bad.taskId && detail?.state === 'COMPLETED') throw new Error('disk full'); event(id, type, detail); };
    const batch = await delegateBatch([bad, task(f, 'b')], 0.05, f.store);
    assert.deepEqual(batch.runs.map(r => r.error?.code ?? r.state), ['STORE_FINALIZE_FAILED', 'COMPLETED']);
    assert.equal(batch.actualSpendUsd, null);
    assert.equal(batch.runs[0].costCheck.reportedUsd, 0.00001);
    assert.equal(batch.runs[0].costCheck.actualUsd, null);
    assert.equal(f.store.get(bad.taskId).costCheck.actualUsd, null);
  });
});

test('the outcome is saved and the slot is free before the cost lookup starts', async t => {
  const f = fixture(t), one = task(f, 'a');
  let during;
  await withProvider(() => {
    const release = f.store.acquire(randomUUID()), other = f.store.acquire(randomUUID());
    during = {saved: f.store.get(one.taskId), slots: [!!release, !!other]};
    release?.(); other?.();
    return 0.00001;
  }, async () => {
    const run = await delegate(one, f.store);
    assert.equal(during.saved.state, 'COMPLETED');
    assert.deepEqual([during.saved.costCheck.actualUsd, during.saved.costCheck.generations[0].lookup], [null, 'pending']);
    assert.deepEqual(during.slots, [true, true]);
    assert.equal(run.costCheck.actualUsd, 0.00001);
  });
});

test('a cost lookup that ends after apply or discard adds the cost and keeps the decision', async t => {
  for (const decide of ['apply', 'discard']) {
    const f = fixture(t), one = parseTask({...task(f, 'a'), allowedOperations: ['read_file', 'write_file'], writablePaths: ['b.txt'], reviewBeforeApply: true});
    await withProvider(() => {
      if (decide === 'apply') applyChanges(f.store, one.taskId, reviewChanges(f.store, one.taskId).reviewToken); else discardChanges(f.store, one.taskId);
      return 0.00001;
    }, async () => {
      await delegate(one, f.store);
      const saved = f.store.get(one.taskId);
      assert.equal(saved.state, decide === 'apply' ? 'COMPLETED' : 'DISCARDED');
      assert.equal(saved.costCheck.actualUsd, 0.00001);
      assert.equal(fs.existsSync(path.join(f.store.dir(one.taskId), 'review.lock')), false);
    });
  }
});

test('a cost lookup that ends during an active decision leaves the saved cost unknown', async t => {
  const f = fixture(t), one = parseTask({...task(f, 'a'), allowedOperations: ['read_file', 'write_file'], writablePaths: ['b.txt'], reviewBeforeApply: true});
  const lock = path.join(f.store.dir(one.taskId), 'review.lock');
  await withProvider(() => { fs.writeFileSync(lock, 'other', {mode: 0o600}); return 0.00001; }, async () => {
    const run = await delegate(one, f.store);
    assert.equal(run.costCheck.actualUsd, 0.00001);
    assert.equal(f.store.get(one.taskId).costCheck.actualUsd, null);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'other', 'the other owner keeps its lock');
  });
});
