// Offline checks of Claude prompt caching over OpenRouter. Synthetic fetch only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {runOpenRouter} from '../dist/providers/openrouter.js';
import {SpendPool} from '../dist/budget.js';

const CLAUDE = 'anthropic/claude-test';
const PRICING = {prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001', input_cache_write: '0.0000025'};
const host = pricing => ({status: 0, supported_parameters: ['tools'], pricing});

// Runs one read followed by one final answer, and records what the bridge sent, reserved and logged.
async function run({model = CLAUDE, hosts = [host(PRICING)], task = {}, budget} = {}) {
  const originalFetch = globalThis.fetch, originalKey = process.env.OPENROUTER_API_KEY;
  const posts = [], events = [];
  process.env.OPENROUTER_API_KEY = 'synthetic-cache-key';
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith('/models')) return Response.json({data: [{id: model, supported_parameters: ['tools'], pricing: PRICING}]});
    if (url.endsWith('/endpoints')) return hosts ? Response.json({data: {endpoints: hosts}}) : new Response('x', {status: 404});
    posts.push(JSON.parse(init.body));
    const usage = {prompt_tokens: 2000, completion_tokens: 5, cost: 0.001, prompt_tokens_details: posts.length === 1 ? {cached_tokens: 0, cache_write_tokens: 1990} : {cached_tokens: 1990, cache_write_tokens: 8}};
    const reading = posts.length === 1 && posts[0].tools.length;
    const message = reading
      ? {role: 'assistant', content: null, tool_calls: [{id: 'c1', type: 'function', function: {name: 'read_file', arguments: '{"path":"a.txt"}'}}]}
      : {role: 'assistant', content: 'done'};
    return Response.json({id: `gen-${posts.length}`, model, usage, choices: [{finish_reason: reading ? 'tool_calls' : 'stop', message}]});
  };
  try {
    const result = await runOpenRouter({
      task: {version: 1, taskId: '00000000-0000-4000-8000-00000000000a', correlationId: 'cache', provider: 'openrouter', backend: 'api', model, instructions: 'Read a.txt', workspaceRoot: '/tmp', allowedOperations: ['read_file'], readablePaths: ['a.txt'], writablePaths: [], maxRuntimeMs: 10000, maxToolSteps: 3, maxSpendUsd: 1, expectedOutput: 'done', resultFormat: 'text', networkPolicy: 'provider-only', ...task},
      workspace: '/tmp', configPath: '/tmp/c.json', signal: new AbortController().signal, tools: {execute: async () => 'text'}, budget,
      event: (type, detail) => events.push({type, detail}),
    });
    assert.equal(result.output, 'done');
    return {posts, events};
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = originalKey;
  }
}
const off = ({posts, events}) => {
  assert.ok(posts.length > 0);
  for (const post of posts) { assert.equal('cache_control' in post, false); assert.equal('session_id' in post, false); }
  assert.equal(events.some(e => e.type === 'prompt_cache'), false);
};

test('every Claude turn asks for caching, on one session, and logs cache use', async () => {
  const {posts, events} = await run();
  assert.equal(posts.length, 2);
  for (const post of posts) assert.deepEqual(post.cache_control, {type: 'ephemeral'});
  assert.match(posts[0].session_id, /^[0-9a-f-]{36}$/);
  assert.equal(posts[1].session_id, posts[0].session_id);
  assert.notEqual((await run()).posts[0].session_id, posts[0].session_id, 'each run has its own session');
  const responses = events.filter(e => e.type === 'provider_response').map(e => [e.detail.cachedTokens, e.detail.cacheWriteTokens]);
  assert.deepEqual(responses, [[0, 1990], [1990, 8]]);
});

test('the spending reservation covers a full cache write at the highest listed rate', async () => {
  const reserved = [];
  class Recorder extends SpendPool { reserve(amount) { reserved.push(amount); return super.reserve(amount); } }
  const {posts} = await run({hosts: [host(PRICING), {...host({...PRICING, input_cache_write: '0.0000040'}), status: -5}], budget: new Recorder(1)});
  posts.forEach((post, i) => {
    const bytes = Buffer.byteLength(JSON.stringify({messages: post.messages, tools: post.tools})) + 4096;
    assert.ok(Math.abs(reserved[i] - (bytes * 0.000004 + post.max_tokens * 0.00001)) < 1e-12);
  });
});

test('caching stays off for other models and for tasks without tools', async () => {
  off(await run({model: 'example/other-model'}));
  off(await run({task: {allowedOperations: [], readablePaths: []}}));
});

test('under a spending cap, an unknown cache-write rate keeps caching off', async () => {
  const {input_cache_write: _, ...unpriced} = PRICING;
  off(await run({hosts: [host(PRICING), host(unpriced)]}));
  off(await run({hosts: [host({...PRICING, overrides: [{prompt: '0.000004'}]})]}));
  off(await run({hosts: null}));
  // Without a cap there is nothing to reserve, so caching does not need the rate.
  assert.deepEqual((await run({hosts: null, task: {maxSpendUsd: null}})).posts[0].cache_control, {type: 'ephemeral'});
});
