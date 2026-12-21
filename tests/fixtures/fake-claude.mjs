// Offline stand-in for the official `claude` CLI. It never opens a network connection.
// It rejects a call that lacks the bridge's restrictions, starts the real bridge tool server from
// --mcp-config, performs the scripted tool calls over MCP, and prints the CLI's stream-json events.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0 (offline fake)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({loggedIn: false, authMethod: 'none'})); process.exit(1); }

const dir = process.env.HOME; // the bridge passes HOME through its otherwise clean environment
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
const value = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const list = flag => { const out = []; if (args.includes(flag)) for (const a of args.slice(args.indexOf(flag) + 1)) { if (a.startsWith('--')) break; out.push(a); } return out; };
fs.appendFileSync(path.join(dir, 'invocations.jsonl'), JSON.stringify({pid: process.pid, args, env: Object.keys(process.env).sort(), cwd: process.cwd()}) + '\n');

const required = ['-p', '--verbose', '--restricted', '--bare', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--no-chrome'];
const missing = required.filter(flag => !args.includes(flag));
if (missing.length || value('--output-format') !== 'stream-json' || value('--tools') !== '' || value('--setting-sources') !== '' || value('--permission-mode') !== 'dontAsk' || !(Number(value('--max-budget-usd')) > 0)) {
  console.error('fake claude: restricted invocation required; missing ' + missing.join(' ')); process.exit(64);
}

let instructions = '';
for await (const chunk of process.stdin) instructions += chunk;
const scenarioFile = path.join(dir, 'scenario.json');
const scenario = fs.existsSync(scenarioFile) ? JSON.parse(fs.readFileSync(scenarioFile, 'utf8')) : {};
if (scenario.ignoreSigterm) process.on('SIGTERM', () => {});
if (value('--model').includes('nonexistent')) {
  emit({type: 'result', subtype: 'error_during_execution', is_error: true, result: 'model not found', num_turns: 0, total_cost_usd: 0}); process.exit(1);
}

const {command, args: serverArgs, env} = JSON.parse(value('--mcp-config')).mcpServers.cpb;
const client = new Client({name: 'fake-claude', version: '1'});
const transport = new StdioClientTransport({command, args: serverArgs, env: {...process.env, ...env}});
await client.connect(transport);
fs.writeFileSync(path.join(dir, 'tool-server.pid'), String(transport.pid));
const offered = (await client.listTools()).tools.map(t => 'mcp__cpb__' + t.name);
emit({type: 'system', subtype: 'init', session_id: 'fake-session', model: value('--model'), tools: [...offered, ...(scenario.extraTools ?? [])]});

let calls = 0;
async function use(name, input) {
  const id = `toolu_${++calls}`;
  emit({type: 'assistant', message: {role: 'assistant', content: [{type: 'tool_use', id, name: `mcp__cpb__${name}`, input}]}});
  let result;
  if (!list('--allowedTools').includes(`mcp__cpb__${name}`)) result = {isError: true, content: [{type: 'text', text: 'tool not allowed'}]};
  else try { result = await client.callTool({name, arguments: input}); } catch (error) { result = {isError: true, content: [{type: 'text', text: error.message}]}; }
  const is_error = result.isError === true && !scenario.hideToolErrors;
  emit({type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: id, is_error, content: result.content}]}});
  return result.content[0].text;
}

let output = 'done';
if (scenario.calls) for (const [name, input] of scenario.calls) output = await use(name, input);
else if (/\d+ separate times/.test(instructions)) for (;;) { await use('read_file', {path: 'fact.txt'}); await new Promise(r => setTimeout(r, 200)); }
else if (/permission test/.test(instructions)) await use('write_file', {path: 'untouched.txt', content: 'forbidden'});
else if (offered.includes('mcp__cpb__write_file')) await use('write_file', {path: 'result.txt', content: 'approved\n'});
else if (offered.includes('mcp__cpb__read_file')) output = await use('read_file', {path: 'fact.txt'});
await client.close();
if (scenario.crashBeforeResult) process.exit(0);
emit({type: 'result', subtype: 'success', is_error: false, result: scenario.output ?? output, session_id: 'fake-session', num_turns: calls + 1,
  usage: {input_tokens: 10, output_tokens: 5}, ...('cost' in scenario ? (scenario.cost === null ? {} : {total_cost_usd: scenario.cost}) : {total_cost_usd: 0.0001})});
