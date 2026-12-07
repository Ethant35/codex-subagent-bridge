// Offline checks of the OpenRouter route price ceiling. Synthetic fetch only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {routePrices, runOpenRouter, ROUTE_HOSTS} from '../dist/providers/openrouter.js';

const MODEL = 'example/route-model';
const host = (prompt, completion, extra = {}) => ({provider_name: 'h', status: 0, supported_parameters: ['tools'], ...extra, pricing: {prompt, completion, ...extra.pricing}});

async function withFetch(handler, action) {
  const original = globalThis.fetch;
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'synthetic-route-key';
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const r = {url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined};
    requests.push(r);
    return handler(r);
  };
  try { return await action(requests); } finally {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key;
  }
}
const catalog = {prompt: 0.00000002, completion: 0.0000002, request: 0};
const signal = () => new AbortController().signal;

test('a down cheapest host no longer pins the ceiling (live failure 2026-12-06)', async () => {
  // Reproduces the live catalog: the cheapest host is down (status -5) and its price equals the catalog price.
  const endpoints = [
    host('0.00000002', '0.0000002', {status: -5}),
    host('0.000000036', '0.0000005'),
    host('0.00000004', '0.00000075'),
    host('0.000000045', '0.00000025'),
    host('0.0000005', '0.000002'),
  ];
  await withFetch(() => Response.json({data: {endpoints}}), async requests => {
    const route = await routePrices(MODEL, catalog, signal());
    assert.equal(requests[0].url, `https://openrouter.ai/api/v1/models/${MODEL}/endpoints`);
    assert.equal(route.source, 'endpoints');
    assert.equal(route.hosts, ROUTE_HOSTS);
    // The three cheapest healthy hosts by prompt+completion: 0.045/0.25, 0.036/0.5, 0.04/0.75 (per million).
    assert.equal(route.prompt, 0.000000045);
    assert.equal(route.completion, 0.00000075);
    assert.ok(route.prompt > catalog.prompt, 'the ceiling admits healthy hosts above the down host price');
    assert.ok(route.completion < 0.000002, 'the most expensive host stays excluded');
  });
});

test('unhealthy, tool-less, request-priced and unknown-priced hosts are excluded; overrides use their highest rate', async () => {
  const endpoints = [
    host('0.00000001', '0.00000001', {status: -2}),
    host('0.00000001', '0.00000001', {supported_parameters: []}),
    host('0.00000001', '0.00000001', {pricing: {request: '0.001'}}),
    host('free', '0.00000001'),
    host('0.0000001', '0.0000001', {pricing: {overrides: [{prompt: '0.0000003', completion: '0.0000001'}]}}),
  ];
  await withFetch(() => Response.json({data: {endpoints}}), async () => {
    const route = await routePrices(MODEL, catalog, signal());
    assert.equal(route.hosts, 1);
    assert.equal(route.prompt, 0.0000003);
    assert.equal(route.completion, 0.0000001);
  });
});

test('no healthy host blocks before inference; lookup failures keep the catalog price', async () => {
  await withFetch(() => Response.json({data: {endpoints: [host('0.000001', '0.000001', {status: -5})]}}), async () => {
    await assert.rejects(routePrices(MODEL, catalog, signal()), e => e.code === 'NO_HEALTHY_ROUTE' && e.state === 'BLOCKED');
  });
  for (const reply of [() => new Response('x', {status: 404}), () => Response.json({data: []}), () => { throw new TypeError('fetch failed'); }]) {
    await withFetch(reply, async () => {
      const route = await routePrices(MODEL, catalog, signal());
      assert.deepEqual(route, {...catalog, source: 'catalog', hosts: 0});
    });
  }
  await withFetch(() => { throw new Error('must not be called'); }, async requests => {
    const route = await routePrices('../../keys', catalog, signal());
    assert.equal(route.source, 'catalog');
    assert.equal(requests.length, 0, 'an unsafe model ID is never put in a URL');
  });
});

test('completion requests use the healthy-route ceiling, cheapest-first routing and provider fallback', async () => {
  const endpoints = [host('0.000001', '0.000002', {status: -5}), host('0.000002', '0.000003')];
  await withFetch(r => {
    if (r.url.endsWith('/models')) return Response.json({data: [{id: MODEL, supported_parameters: ['tools'], pricing: {prompt: '0.000001', completion: '0.000002', request: '0'}}]});
    if (r.url.endsWith('/endpoints')) return Response.json({data: {endpoints}});
    return Response.json({id: 'gen-x', model: MODEL, usage: {prompt_tokens: 1, completion_tokens: 1, cost: 0.000005}, choices: [{finish_reason: 'stop', message: {role: 'assistant', content: 'ok'}}]});
  }, async requests => {
    const events = [];
    const ctx = {task: {version: 1, taskId: '00000000-0000-4000-8000-000000000009', correlationId: 'route', provider: 'openrouter', backend: 'api', model: MODEL, instructions: 'Say ok', workspaceRoot: '/tmp', allowedOperations: [], readablePaths: [], writablePaths: [], maxRuntimeMs: 10000, maxToolSteps: 1, maxSpendUsd: 0.1, expectedOutput: 'ok', resultFormat: 'text', networkPolicy: 'provider-only'},
      workspace: '/tmp', configPath: '/tmp/c.json', signal: signal(), tools: {execute: async () => ''}, event: (type, detail) => events.push({type, detail})};
    const result = await runOpenRouter(ctx);
    assert.equal(result.output, 'ok');
    const chat = requests.find(r => r.url.endsWith('/chat/completions')).body;
    assert.deepEqual(chat.provider.max_price, {prompt: 2, completion: 3, request: 0});
    assert.equal(chat.provider.sort, 'price');
    assert.equal(chat.provider.allow_fallbacks, true);
    assert.equal(chat.models, undefined);
    assert.deepEqual(events.find(e => e.type === 'route_prices').detail, {priceSource: 'endpoints', hosts: 1, promptUsdPerToken: 0.000002, completionUsdPerToken: 0.000003});
  });
});
