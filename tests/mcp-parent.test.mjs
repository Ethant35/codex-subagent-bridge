// Offline checks of the MCP surface from a parent model's point of view.
// A synthetic fetch replaces OpenRouter; no network or paid inference runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = path.resolve('dist/cli.js');
const MODEL = 'test/parent-model';
const FACT = 'The synthetic fact is 42.\n';

function fixture(t, {key = true} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-parent-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'fact.txt'), FACT);
  fs.writeFileSync(path.join(project, 'draft.txt'), 'original\n');
  const log = path.join(root, 'requests.log');
  const preload = path.join(root, 'synthetic-provider.cjs');
  // Child script: read fact.txt, write draft.txt, then answer with the fact.
  fs.writeFileSync(preload, `const fs=require('node:fs');
${key ? "process.env.OPENROUTER_API_KEY='synthetic-parent-key';" : 'delete process.env.OPENROUTER_API_KEY;'}
globalThis.fetch=async(input,init={})=>{
  const url=String(input);fs.appendFileSync(${JSON.stringify(log)},url+'\\n');
  if(url==='https://openrouter.ai/api/v1/models')return Response.json({data:[{id:'${MODEL}',supported_parameters:['tools'],pricing:{prompt:'0.000001',completion:'0.000001',request:'0'}}]});
  if(url!=='https://openrouter.ai/api/v1/chat/completions')throw new Error('Unexpected request blocked');
  const tools=JSON.parse(init.body).messages.filter(m=>m.role==='tool');
  const reply=(message,finish)=>Response.json({id:'gen-'+tools.length,model:'${MODEL}',usage:{prompt_tokens:10,completion_tokens:5,cost:0.00001},choices:[{finish_reason:finish,message}]});
  const call=(name,args)=>reply({role:'assistant',content:null,tool_calls:[{id:'c'+tools.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
  if(tools.length===0)return call('read_file',{path:'fact.txt'});
  if(tools.length===1)return call('write_file',{path:'draft.txt',content:'Reviewed: '+tools[0].content});
  return reply({role:'assistant',content:tools[0].content},'stop');
};`);
  const env = {PATH: process.env.PATH, CPB_HOME: path.join(root, 'state')};
  return {
    root, project, env,
    requests: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
    async connect() {
      const client = new Client({name: 'parent-test', version: '1'});
      await client.connect(new StdioClientTransport({command: process.execPath, args: ['--require', preload, cli, 'mcp'], env, stderr: 'pipe'}));
      t.after(() => client.close());
      // Listing tools makes the SDK client validate every structuredContent against its declared outputSchema.
      await client.listTools();
      return client;
    },
  };
}

// The exact arguments a parent authors itself; nothing is copied from tool output.
const authored = f => ({directory: f.project, instructions: 'Read fact.txt. Replace draft.txt with "Reviewed: " plus its contents. Return the fact.', readablePaths: ['fact.txt'], writablePaths: ['draft.txt'], reviewBeforeApply: true, model: MODEL});
const texts = result => result.content.filter(c => c.type === 'text').map(c => c.text);

test('discovery explains the two-step flow with described inputs and declared outputs', async t => {
  const f = fixture(t);
  const client = await f.connect();
  const instructions = client.getInstructions();
  assert.match(instructions, /cpb_prepare/);
  assert.match(instructions, /cpb_run/);
  assert.match(instructions, /userApprovedSpend: true/);
  assert.match(instructions, /AWAITING_REVIEW is success/);
  const {tools} = await client.listTools();
  assert.deepEqual(tools.map(x => x.name), ['cpb_prepare', 'cpb_run', 'cpb_run_parallel', 'cpb_delegate']);
  for (const tool of tools) {
    assert.equal(tool.outputSchema?.type, 'object', `${tool.name} declares an output schema`);
    assert.ok(tool.description.length > 80, `${tool.name} has a usable description`);
  }
  const [prepare, run, , legacy] = tools;
  for (const tool of [prepare, run]) {
    for (const [name, schema] of Object.entries(tool.inputSchema.properties)) assert.ok(schema.description, `${tool.name}.${name} is described`);
  }
  assert.ok(prepare.annotations.readOnlyHint);
  assert.deepEqual([...run.inputSchema.required].sort(), ['directory', 'instructions', 'maxSpendUsd', 'userApprovedSpend']);
  assert.ok(run.outputSchema.properties.result, 'run output names the result field');
  assert.match(prepare.description, /cpb_run/);
  assert.match(legacy.description, /cpb_prepare and then cpb_run/);
  assert.deepEqual(f.requests(), []);
});

test('a text-only parent completes prepare and run without copying the envelope', async t => {
  const f = fixture(t);
  const client = await f.connect();
  const prepared = await client.callTool({name: 'cpb_prepare', arguments: authored(f)});
  assert.equal(prepared.isError, false, JSON.stringify(prepared));
  const [json, summary] = texts(prepared);
  assert.deepEqual(JSON.parse(json), prepared.structuredContent);
  assert.match(summary, /No inference ran/);
  assert.match(summary, /cpb_run with the same arguments plus maxSpendUsd and userApprovedSpend: true/);
  assert.deepEqual(f.requests(), [], 'prepare makes no provider requests');
  assert.equal(fs.existsSync(f.env.CPB_HOME), false, 'prepare writes no state');

  const result = await client.callTool({name: 'cpb_run', arguments: {...authored(f), maxSpendUsd: 0.02, userApprovedSpend: true, maxToolSteps: 4}});
  assert.equal(result.isError, false, JSON.stringify(result));
  const [runJson, runText] = texts(result);
  const run = JSON.parse(runJson);
  assert.deepEqual(run, result.structuredContent);
  assert.equal(run.state, 'AWAITING_REVIEW');
  assert.equal(run.result.output, FACT);
  assert.equal(run.task.maxSpendUsd, 0.02);
  assert.equal(run.task.maxToolSteps, 4);
  assert.deepEqual(run.proposedPaths, ['draft.txt']);
  assert.match(runText, /^State: AWAITING_REVIEW\. Run ID: /);
  assert.match(runText, /cpb review /);
  assert.ok(runText.endsWith(FACT), 'summary ends with the exact child output');
  assert.equal(fs.readFileSync(path.join(f.project, 'draft.txt'), 'utf8'), 'original\n', 'project is unchanged until apply');
  assert.equal(f.requests().filter(u => u.endsWith('/chat/completions')).length, 3);

  const review = spawnSync(process.execPath, [cli, 'review', run.id, '--json'], {env: f.env, encoding: 'utf8'});
  assert.equal(review.status, 0, review.stdout + review.stderr);
  assert.equal(JSON.parse(review.stdout).changes[0].path, 'draft.txt');
});

test('cpb_run refuses missing consent, a zero cap and a copied envelope before any state or request', async t => {
  const f = fixture(t);
  const client = await f.connect();
  const base = authored(f);
  const prepared = (await client.callTool({name: 'cpb_prepare', arguments: base})).structuredContent.task;
  const bad = [
    {...base, maxSpendUsd: 0.02},
    {...base, maxSpendUsd: 0.02, userApprovedSpend: false},
    {...base, maxSpendUsd: 0, userApprovedSpend: true},
    {...base, maxSpendUsd: -1, userApprovedSpend: true},
    {...base, maxSpendUsd: '0.02', userApprovedSpend: true},
    {...base, maxSpendUsd: 1001, userApprovedSpend: true},
    {...prepared, maxSpendUsd: 0.02, userApprovedSpend: true},
    {task: prepared, maxSpendUsd: 0.02, userApprovedSpend: true},
  ];
  for (const args of bad) {
    const result = await client.callTool({name: 'cpb_run', arguments: args});
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.ok(texts(result).join('\n').length > 0, 'refusal explains itself');
  }
  assert.deepEqual(f.requests(), []);
  assert.equal(fs.existsSync(f.env.CPB_HOME), false);
});

test('missing credentials return a structured BLOCKED run without provider requests', async t => {
  const f = fixture(t, {key: false});
  const client = await f.connect();
  const result = await client.callTool({name: 'cpb_run', arguments: {...authored(f), maxSpendUsd: 0.02, userApprovedSpend: true}});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.state, 'BLOCKED');
  assert.equal(result.structuredContent.error.code, 'MISSING_CREDENTIALS');
  assert.match(texts(result)[1], /Error MISSING_CREDENTIALS/);
  assert.deepEqual(f.requests(), []);
});

test('structured error results still match the declared output schemas', async t => {
  const f = fixture(t);
  const client = await f.connect(); // listTools enables client-side output validation
  const prepare = await client.callTool({name: 'cpb_prepare', arguments: {directory: path.join(f.root, 'missing'), instructions: 'Read'}});
  assert.equal(prepare.isError, true);
  assert.ok(prepare.structuredContent.error.code);
  const run = await client.callTool({name: 'cpb_run', arguments: {...authored(f), directory: path.join(f.root, 'missing'), maxSpendUsd: 0.02, userApprovedSpend: true}});
  assert.equal(run.isError, true);
  assert.ok(run.structuredContent.error.code);
  assert.match(run.content[1].text, /^Error /);
});

test('an invented tool name fails cleanly and leaves the server usable', async t => {
  const f = fixture(t);
  const client = await f.connect();
  for (const name of ['tools.cpb_prepare', 'cpb__cpb_prepare', 'prepare']) {
    let outcome;
    try { outcome = await client.callTool({name, arguments: authored(f)}); } catch (error) { outcome = {isError: true, text: error.message}; }
    assert.equal(outcome.isError, true);
    assert.match(JSON.stringify(outcome), /not found/);
  }
  const prepared = await client.callTool({name: 'cpb_prepare', arguments: authored(f)});
  assert.equal(prepared.isError, false);
});
