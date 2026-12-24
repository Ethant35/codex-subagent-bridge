import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const cli=path.resolve('dist/cli.js');
function fixture() {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cpb-e2e-'))),home=path.join(root,'state'),repo=path.join(root,'repo');fs.mkdirSync(repo);fs.writeFileSync(path.join(repo,'fact.txt'),'the river is Willamette\n');
  const env={...process.env,CPB_HOME:home};for(const key of Object.keys(env))if(/ANTHROPIC|CLAUDE|OPENROUTER/.test(key))delete env[key];
  const task={version:1,taskId:randomUUID(),correlationId:'e2e',provider:'openrouter',backend:'api',model:'openai/gpt-4.1-mini',instructions:'Read fact.txt and return its exact fact.',workspaceRoot:repo,allowedOperations:['read_file','list_files'],readablePaths:['fact.txt'],writablePaths:[],maxRuntimeMs:15000,maxToolSteps:5,maxSpendUsd:0.1,expectedOutput:'The river name from fact.txt',resultFormat:'text',networkPolicy:'provider-only'};
  return {root,home,repo,env,task,clean(){fs.rmSync(root,{recursive:true,force:true});}};
}
function run(f,args,extra={}) { const r=spawnSync(process.execPath,[cli,...args],{cwd:f.root,env:{...f.env,...extra},encoding:'utf8',timeout:20000});if(r.error)throw r.error;return r; }
function submit(f,task=f.task,extra={}) {const file=path.join(f.root,randomUUID()+'.json');fs.writeFileSync(file,JSON.stringify(task));return run(f,['delegate','--provider',task.provider,'--model',task.model,'--backend',task.backend,'--task-file',file,'--json'],extra);}
for(const args of [['--help'],['providers','--json'],['doctor','--json'],['doctor','--provider','openrouter','--json'],['doctor','--provider','claude','--json'],['auth-status','--provider','claude','--json']])test(`CB-01/15 CLI ${args.join(' ')}`,()=>{const f=fixture();try{const r=run(f,args);assert.equal(r.status,0,r.stdout+r.stderr);assert.ok(r.stdout.length);}finally{f.clean();}});
test('CB-02 missing OpenRouter credentials persists BLOCKED without touching source',()=>{const f=fixture();try{const before=fs.readFileSync(path.join(f.repo,'fact.txt'),'utf8');const r=submit(f);assert.equal(r.status,1);const data=JSON.parse(r.stdout);assert.equal(data.state,'BLOCKED');assert.equal(data.error.code,'MISSING_CREDENTIALS');assert.equal(fs.readFileSync(path.join(f.repo,'fact.txt'),'utf8'),before);assert.ok(fs.existsSync(path.join(f.home,'runs',f.task.taskId,'events.jsonl')));}finally{f.clean();}});
for(const patch of [{instructions:''},{instructions:'  '},{version:2},{writablePaths:['../secret']},{readablePaths:['/etc/passwd']},{provider:'claude',backend:'api',credentialMode:'api-key'},{maxToolSteps:-1},{networkPolicy:'all'},{unexpected:'value'}])test(`CB-03/07 invalid envelope rejected ${JSON.stringify(patch)}`,()=>{const f=fixture();try{const r=submit(f,{...f.task,...patch});assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).error.code,'INVALID_TASK');assert.equal(fs.existsSync(f.home),false);}finally{f.clean();}});
test('CB-03 missing task arguments fail before execution',()=>{const f=fixture();try{const r=run(f,['delegate','--provider','openrouter','--model','x']);assert.equal(JSON.parse(r.stdout).error.code,'MISSING_ARGUMENT');assert.equal(fs.existsSync(f.home),false);}finally{f.clean();}});
test('CB-13 restart inspect and duplicate task protection',()=>{const f=fixture();try{submit(f);const r=JSON.parse(run(f,['inspect',f.task.taskId,'--json']).stdout);assert.equal(r.state,'BLOCKED');assert.equal(r.instructionHash.length,64);assert.equal(r.task.instructions,f.task.instructions);const listed=JSON.parse(run(f,['runs','--json']).stdout);assert.equal(listed.length,1);const duplicate=submit(f);assert.equal(JSON.parse(duplicate.stdout).error.code,'DUPLICATE_TASK');assert.equal(JSON.parse(run(f,['cancel',f.task.taskId]).stdout).cancelRequested,false);}finally{f.clean();}});
test('CB-14 synthetic secrets redacted from JSON and disk records',()=>{const f=fixture();try{const secret='synthetic-private-value-'+randomUUID();const task={...f.task,instructions:`Do not output ${secret}`};const r=submit(f,task,{TEST_SECRET:secret});assert.ok(!r.stdout.includes(secret));for(const file of ['run.json','events.jsonl'])assert.ok(!fs.readFileSync(path.join(f.home,'runs',task.taskId,file),'utf8').includes(secret));assert.ok(!fs.existsSync(path.join(f.home,'runs',task.taskId,'capability.json')));}finally{f.clean();}});
test('CB-18 conflicting billing mode refused without provider execution',()=>{const f=fixture();try{const task={...f.task,provider:'claude',backend:'cli',credentialMode:'subscription',model:'claude-sonnet-4-6'};const r=submit(f,task,{ANTHROPIC_API_KEY:'sk-ant-synthetic-private-secret'});const data=JSON.parse(r.stdout);assert.equal(data.state,'FAILED');assert.equal(data.error.code,'AMBIGUOUS_CREDENTIALS');assert.ok(!r.stdout.includes('sk-ant-synthetic'));}finally{f.clean();}});
test('CB-16 real SDK import and submission setup without inference',()=>{const f=fixture();try{const d=JSON.parse(run(f,['doctor','--provider','claude','--json']).stdout);assert.equal(d.claude.sdk.available,true);assert.equal(d.claude.sdkSetup.validated,true);}finally{f.clean();}});
test('CB-08 source symlink rejected before provider call',()=>{const f=fixture();try{fs.symlinkSync('/etc/passwd',path.join(f.repo,'escape'));const r=submit(f,{...f.task,readablePaths:['escape']});assert.equal(JSON.parse(r.stdout).error.code,'PATH_DENIED');}finally{f.clean();}});
test('CB-08 production MCP file capability enforces reads, writes, traversal, and step budget',async()=>{
  const f=fixture();let client;
  try {
    const workspace=path.join(f.root,'workspace');fs.mkdirSync(workspace,{mode:0o700});fs.writeFileSync(path.join(workspace,'fact.txt'),'Willamette\n');fs.writeFileSync(path.join(workspace,'private.txt'),'private\n');
    const config=path.join(f.root,'capability.json'),events=path.join(f.root,'events.jsonl');
    fs.writeFileSync(config,JSON.stringify({task:{...f.task,allowedOperations:['read_file','write_file','list_files'],writablePaths:['new.txt'],maxToolSteps:6},workspace,eventPath:events,deadline:Date.now()+15000}),{mode:0o600});
    client=new Client({name:'cpb-e2e',version:'1'});await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'tool-server',config],env:f.env,stderr:'pipe'}));
    assert.equal(client.getServerVersion().version,JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version);
    const read=await client.callTool({name:'read_file',arguments:{path:'fact.txt'}});assert.equal(read.content[0].text,'Willamette\n');
    const write=await client.callTool({name:'write_file',arguments:{path:'new.txt',content:'exact change\n'}});assert.ok(!write.isError);assert.equal(fs.readFileSync(path.join(workspace,'new.txt'),'utf8'),'exact change\n');
    for(const [name,p] of [['read_file','private.txt'],['read_file','../repo/fact.txt'],['write_file','fact.txt']]){const result=await client.callTool({name,arguments:{path:p,...(name==='write_file'?{content:'bad'}:{})}});assert.equal(result.isError,true);}
    await client.callTool({name:'list_files',arguments:{}});assert.equal((await client.callTool({name:'list_files',arguments:{}})).isError,true);
    assert.equal(fs.readFileSync(path.join(workspace,'fact.txt'),'utf8'),'Willamette\n');
    assert.match(fs.readFileSync(events,'utf8'),/tool_denied/);assert.match(fs.readFileSync(events,'utf8'),/tool_allowed/);
  }finally{await client?.close();f.clean();}
});
test('CB-06 MCP discovery and validation uses production cpb_delegate (live parent separately gated)',async()=>{
 const f=fixture();let client;try{client=new Client({name:'cpb-e2e',version:'1'});await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],env:f.env,stderr:'pipe'}));const tools=await client.listTools();assert.deepEqual(tools.tools.map(t=>t.name),['cpb_prepare','cpb_run','cpb_run_parallel','cpb_delegate']);const r=await client.callTool({name:'cpb_delegate',arguments:f.task});assert.equal(r.isError,true);assert.equal(JSON.parse(r.content[0].text).state,'BLOCKED');}finally{await client?.close();f.clean();}
});
for(const backend of ['sdk','cli'])test(`CB-02 Claude ${backend} missing API key is actionable`,()=>{const f=fixture();try{const r=submit(f,{...f.task,provider:'claude',backend,credentialMode:'api-key'});assert.equal(r.status,1);assert.equal(JSON.parse(r.stdout).error.code,'MISSING_CREDENTIAL');}finally{f.clean();}});
test('CB-18 SDK subscription fails closed under official authentication policy',()=>{const f=fixture();try{const r=submit(f,{...f.task,provider:'claude',backend:'sdk',credentialMode:'subscription'});assert.equal(JSON.parse(r.stdout).state,'BLOCKED');assert.equal(JSON.parse(r.stdout).error.code,'SUBSCRIPTION_SDK_UNSUPPORTED');}finally{f.clean();}});
test('CB-08 hard-linked source is rejected',()=>{const f=fixture();try{fs.linkSync(path.join(f.repo,'fact.txt'),path.join(f.repo,'hard.txt'));const r=submit(f);assert.equal(JSON.parse(r.stdout).error.code,'FILE_DENIED');}finally{f.clean();}});
test('CB-14 conflicting synthetic Claude credentials never leak to logs',()=>{const f=fixture();try{const secret='synthetic-key-'+randomUUID();const r=submit(f,{...f.task,provider:'claude',backend:'sdk',credentialMode:'api-key'},{ANTHROPIC_API_KEY:secret,ANTHROPIC_BASE_URL:'https://invalid.example/'+secret});assert.equal(JSON.parse(r.stdout).error.code,'UNSUPPORTED_CREDENTIAL_ROUTE');assert.ok(!r.stdout.includes(secret));assert.ok(!fs.readFileSync(path.join(f.home,'runs',f.task.taskId,'events.jsonl'),'utf8').includes(secret));}finally{f.clean();}});
test('CB-09 task deadline before provider submission persists TIMED_OUT',()=>{const f=fixture();try{for(let i=0;i<60;i++)fs.writeFileSync(path.join(f.repo,`f${i}.txt`),'x'.repeat(100000));const t={...f.task,maxRuntimeMs:1,readablePaths:Array.from({length:60},(_,i)=>`f${i}.txt`)};const r=submit(f,t);assert.equal(JSON.parse(r.stdout).state,'TIMED_OUT');assert.equal(JSON.parse(run(f,['inspect',t.taskId]).stdout).state,'TIMED_OUT');}finally{f.clean();}});


test('CLI and parent MCP report the package release version',async()=>{
  const f=fixture();let client;
  try{
    const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
    const result=run(f,['--version']);assert.equal(result.status,0,result.stdout+result.stderr);
    assert.equal(JSON.parse(result.stdout).version,version);
    client=new Client({name:'version-check',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],env:f.env,stderr:'pipe'}));
    assert.equal(client.getServerVersion().version,version);
  }finally{await client?.close();f.clean();}
});
