// Seeded stress of concurrent batches under shared caps, with an independent spend ledger. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {SpendPool} from '../dist/budget.js';
import {delegateBatch} from '../dist/batch.js';
import {Store} from '../dist/store.js';

const PRICE = 0.000001, EPS = 1e-12;
const random = seed => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const close = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} vs ${b}`);

test('spend pool stress: random reservations and settlements match an independent ledger', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = random(seed), cap = 0.001 + r(), pool = new SpendPool(cap), open = [];
    let charged = 0, known = 0, unknown = false;
    for (let step = 0; step < 200; step++) {
      if (r() < 0.6) {
        const amount = r() * cap * 0.4, held = open.reduce((a, x) => a + x.amount, 0), room = cap - charged - held;
        const ticket = pool.reserve(amount);
        if (Math.abs(amount - room) > EPS) assert.equal(!!ticket, amount < room, `seed ${seed} step ${step}`);
        if (ticket) open.push({ticket, amount});
      } else if (open.length) {
        const [{ticket, amount}] = open.splice(Math.floor(r() * open.length), 1);
        const cost = r() < 0.2 ? [null, NaN, -1, Infinity, undefined][Math.floor(r() * 5)] : amount * r();
        ticket.settle(cost); ticket.settle(0); // a second settlement must not refund anything
        if (Number.isFinite(cost) && cost >= 0) { charged += cost; known += cost; } else { charged += amount; unknown = true; }
      }
      const held = open.reduce((a, x) => a + x.amount, 0);
      close(pool.committedUsd(), charged + held, `seed ${seed}`);
      assert.ok(pool.committedUsd() <= cap + EPS, `seed ${seed}: over the cap`);
      close(pool.reportedUsd(), known, `seed ${seed}`);
      assert.equal(pool.hasUnknownCost(), unknown);
    }
  }
});

test('a reported cost above its reservation is charged in full and stops later requests', () => {
  const pool = new SpendPool(0.01);
  pool.reserve(0.004).settle(0.02);
  assert.equal(pool.committedUsd(), 0.02);
  assert.equal(pool.available(), 0);
  assert.equal(pool.reserve(0.000001), undefined);
});

test('batch stress: random costs, failures and cancels keep every cap, total and record truthful', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-stress-')));
  const original = globalThis.fetch, key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'synthetic-stress-key';
  t.after(() => {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key;
    fs.rmSync(root, {recursive: true, force: true});
  });
  const store = new Store(path.join(root, 'state')), project = path.join(root, 'project');
  fs.mkdirSync(project);
  const ledgers = new Map(), costs = new Map(), seen = {states: new Set(), outcomes: new Set(), knownTotals: 0, unknownTotals: 0};
  let r, inFlight = 0, most = 0, serial = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith('/models')) return Response.json({data: [{id: 'test/stress', supported_parameters: ['tools'], pricing: {prompt: String(PRICE), completion: String(PRICE), request: '0'}}]});
    if (url.endsWith('/endpoints')) return new Response('', {status: 404});
    if (url.includes('/generation?id=')) {
      const id = new URL(url).searchParams.get('id'), {cost, ledger} = costs.get(id), kind = r() < 0.92 ? 'ok' : ['401', 'throw', 'negative', 'wrong-id', 'text'][Math.floor(r() * 5)];
      if (kind === 'ok') { ledger.actual += cost; return Response.json({data: {id, total_cost: cost}}); }
      ledger.actualUnknown = true;
      if (kind === 'throw') throw new TypeError('synthetic lookup failure');
      if (kind === '401') return new Response('', {status: 401});
      if (kind === 'text') return new Response('not json');
      return Response.json({data: kind === 'negative' ? {id, total_cost: -1} : {id: 'gen-other', total_cost: cost}});
    }
    if (!url.endsWith('/chat/completions')) throw new Error('Unexpected request blocked');
    const body = JSON.parse(init.body), [, batch, file] = body.messages[1].content.split(' '), ledger = ledgers.get(batch);
    const worst = (Buffer.byteLength(JSON.stringify({messages: body.messages, tools: body.tools})) + 4096) * PRICE + body.max_tokens * PRICE;
    ledger.requests++; ledger.held += worst;
    assert.ok(ledger.charged + ledger.held <= ledger.cap + EPS, `${batch}: worst case exceeds the cap`);
    assert.equal(ledger.aborted, false, `${batch}: request after abort`);
    most = Math.max(most, ++inFlight);
    let known = null;
    try {
      await new Promise((resolve, reject) => { const timer = setTimeout(resolve, r() * 8); init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); }, {once: true}); });
      const kind = r() < 0.9 ? 'ok' : ['no-cost', '500', 'throw'][Math.floor(r() * 3)];
      seen.outcomes.add(kind);
      if (kind === 'throw') throw new TypeError('synthetic connection failure');
      if (kind === '500') { ledger.actualUnknown = true; return new Response('', {status: 500}); }
      const id = `gen-${++serial}`, cost = worst * r() * 0.5;
      costs.set(id, {cost, ledger});
      if (kind === 'ok') known = cost;
      const step = body.messages.filter(m => m.role === 'tool').length;
      const message = step === 0 ? {role: 'assistant', content: null, tool_calls: [{id: 'c', type: 'function', function: {name: 'write_file', arguments: JSON.stringify({path: file, content: file})}}]} : {role: 'assistant', content: file};
      return Response.json({id, model: 'test/stress', usage: {prompt_tokens: 1, completion_tokens: 1, ...(kind === 'ok' ? {cost} : {})}, choices: [{finish_reason: step ? 'stop' : 'tool_calls', message}]});
    } catch (error) { ledger.actualUnknown = true; throw error; }
    finally {
      inFlight--; ledger.held -= worst;
      if (known === null) { ledger.charged += worst; ledger.reportedUnknown = true; } else { ledger.charged += known; ledger.reported += known; }
    }
  };
  for (let seed = 1; seed <= 25; seed++) {
    r = random(seed);
    await Promise.all(Array.from({length: 3}, async (_, b) => {
      const name = `s${seed}b${b}`, cap = 0.007 + r() * 0.06, stop = new AbortController();
      const ledger = {cap, held: 0, charged: 0, reported: 0, actual: 0, requests: 0, reportedUnknown: false, actualUnknown: false, aborted: false};
      ledgers.set(name, ledger);
      const tasks = Array.from({length: 2 + Math.floor(r() * 7)}, (_, i) => ({
        version: 1, taskId: randomUUID(), correlationId: 'stress', provider: 'openrouter', backend: 'api', model: 'test/stress', instructions: `Write ${name} ${name}-${i}.txt`,
        workspaceRoot: project, allowedOperations: ['write_file'], readablePaths: [], writablePaths: [`${name}-${i}.txt`], maxRuntimeMs: 60000, maxToolSteps: 3, maxSpendUsd: 1, expectedOutput: 'name', resultFormat: 'text', networkPolicy: 'provider-only',
      }));
      const timers = [];
      if (r() < 0.25) timers.push(setTimeout(() => { ledger.aborted = true; stop.abort(); }, r() * 150));
      if (r() < 0.4) timers.push(setTimeout(() => { try { store.cancel(tasks[0].taskId); } catch { /* not created yet */ } }, r() * 60));
      const result = await delegateBatch(tasks, cap, store, stop.signal);
      timers.forEach(clearTimeout);
      assert.deepEqual(result.runs.map(x => x.id), tasks.map(x => x.taskId), `${name}: one result per task, in order`);
      close(result.committedSpendUsd, ledger.charged, `${name} committed`);
      assert.ok(result.committedSpendUsd <= cap + EPS, `${name}: over the cap`);
      if (ledger.reportedUnknown) assert.equal(result.reportedSpendUsd, null, name); else close(result.reportedSpendUsd, ledger.reported, `${name} reported`);
      if (ledger.actualUnknown) { assert.equal(result.actualSpendUsd, null, name); seen.unknownTotals++; } else { close(result.actualSpendUsd, ledger.actual, `${name} actual`); seen.knownTotals++; }
      let sent = 0;
      for (const [i, run] of result.runs.entries()) {
        seen.states.add(run.error?.code ?? run.state);
        sent += run.costCheck?.generations.length ?? 0;
        const saved = store.get(run.id);
        assert.deepEqual([saved.state, saved.costCheck], [run.state, run.costCheck], `${name}-${i}`);
        assert.equal(fs.existsSync(path.join(project, `${name}-${i}.txt`)), run.state === 'COMPLETED', `${name}-${i}: only completed tasks publish`);
        if (run.state === 'COMPLETED') assert.equal(run.result.output, `${name}-${i}.txt`, 'no result crosses tasks');
      }
      assert.equal(sent, ledger.requests, `${name}: every request is accounted for once`);
    }));
  }
  assert.ok(most === 2, `two requests at most, and the slots were contended (${most})`);
  for (const state of ['COMPLETED', 'BUDGET_EXHAUSTED', 'CANCELLED']) assert.ok(seen.states.has(state), `${state} reached: ${[...seen.states]}`);
  assert.equal(seen.outcomes.size, 4, [...seen.outcomes].join());
  assert.ok(seen.knownTotals > 5 && seen.unknownTotals > 5, JSON.stringify(seen));
  assert.equal(process.listenerCount('SIGINT') + process.listenerCount('SIGTERM'), 0, 'no signal listener leaks');
  t.diagnostic(`75 batches, ${[...ledgers.values()].reduce((a, l) => a + l.requests, 0)} requests, ${seen.knownTotals} known and ${seen.unknownTotals} unknown totals`);
});
