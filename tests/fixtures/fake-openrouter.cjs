// Offline OpenRouter for whole-process tests, loaded with --require. CPB_FAKE holds the scenario:
//   hang: chat requests never answer    lookup: "ok" | "hang" | HTTP status | {until: file}
//   lookup {until}: the lookup stays open until the file exists, then fails with 401
//   killAtRename: SIGKILL this process just before its Nth file rename    log: request log that survives a crash
// The child writes every file named in the instructions ("Write a.txt b.txt"), then answers.
const fs = require('node:fs');
const scenario = JSON.parse(process.env.CPB_FAKE);
process.env.OPENROUTER_API_KEY = 'synthetic-crash-key';
const log = line => fs.appendFileSync(scenario.log, `${line} ${Date.now()}\n`);
const never = signal => new Promise((_, reject) => { const t = setInterval(() => {}, 1000); signal.addEventListener('abort', () => { clearInterval(t); reject(signal.reason); }, {once: true}); });
let renames = 0;
const rename = fs.renameSync;
fs.renameSync = (...args) => { if (++renames === scenario.killAtRename) { log('killed'); process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); } return rename(...args); };
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.endsWith('/models')) return Response.json({data: [{id: 'test/model', supported_parameters: ['tools'], pricing: {prompt: '0.000001', completion: '0.000001', request: '0'}}]});
  if (url.endsWith('/endpoints')) return new Response('', {status: 404});
  if (url.includes('/generation?id=')) {
    log('lookup');
    if (scenario.lookup === 'hang') return never(init.signal);
    if (scenario.lookup?.until) {
      while (!fs.existsSync(scenario.lookup.until)) { init.signal.throwIfAborted(); await new Promise(r => setTimeout(r, 10)); }
      return new Response('', {status: 401});
    }
    if (typeof scenario.lookup === 'number') return new Response('', {status: scenario.lookup});
    return Response.json({data: {id: new URL(url).searchParams.get('id'), total_cost: 0.001}});
  }
  if (!url.endsWith('/chat/completions')) throw new Error('Unexpected request blocked');
  const {messages} = JSON.parse(init.body);
  log('chat');
  if (scenario.hang) return never(init.signal);
  await new Promise(r => setTimeout(r, scenario.delay ?? 0));
  log('answered');
  const files = messages[1].content.split(' ').slice(1), step = messages.filter(m => m.role === 'tool').length;
  const message = step < files.length ? {role: 'assistant', content: null, tool_calls: [{id: `c${step}`, type: 'function', function: {name: 'write_file', arguments: JSON.stringify({path: files[step], content: `new ${files[step]}\n`})}}]} : {role: 'assistant', content: 'done'};
  return Response.json({id: `gen-${require('node:crypto').randomUUID()}`, model: 'test/model', usage: {prompt_tokens: 1, completion_tokens: 1, cost: 0.001}, choices: [{finish_reason: step < files.length ? 'tool_calls' : 'stop', message}]});
};
