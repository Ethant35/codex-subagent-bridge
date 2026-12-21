// Secret masking: harmless settings must not corrupt records, and real secrets must stay masked everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {PROTOCOL_VALUES, isSecretVariable} from '../dist/redact.js';
import {taskSchema} from '../dist/schema.js';

const cli = path.resolve('dist/cli.js');
const redactModule = path.resolve('dist/redact.js');
const base = {PATH: process.env.PATH, HOME: os.tmpdir()};

/** The masking rules before the harmless-value fix, kept to prove that real secrets are handled identically. */
function legacyRedact(env, input) {
  const secrets = Object.entries(env).filter(([k, v]) => v && /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k)).map(([, v]) => v).filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
  const text = value => {
    let s = value;
    for (const secret of secrets) s = s.split(secret).join('[REDACTED]');
    return s.replace(/\b(?:sk-(?:or-|ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]').replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]');
  };
  const walk = v => typeof v === 'string' ? text(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(authorization|api.?key|token|secret|password)$/i.test(k) ? '[REDACTED]' : walk(x)])) : v;
  return walk(input);
}
/** The redactor reads the environment once at load, so each environment needs its own process. */
function redactWith(env, value) {
  const code = `import(${JSON.stringify(redactModule)}).then(m=>{let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify(m.redact(JSON.parse(s)))));});`;
  const r = spawnSync(process.execPath, ['-e', code], {env: {...base, ...env}, input: JSON.stringify(value), encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function fixture(t, directory = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-redact-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = path.join(root, directory);
  fs.mkdirSync(project);
  const run = (env, args) => spawnSync(process.execPath, [cli, ...args], {env: {...base, CPB_HOME: path.join(root, 'state'), ...env}, encoding: 'utf8', timeout: 20000});
  const submit = (env, patch = {}) => {
    const task = {version: 1, taskId: randomUUID(), correlationId: 'redaction', provider: 'claude', backend: 'cli', credentialMode: 'subscription', model: 'claude-haiku-5-5',
      instructions: 'Keep the notes in the store.', workspaceRoot: project, allowedOperations: [], readablePaths: [], writablePaths: [], maxRuntimeMs: 5000, maxToolSteps: 1,
      maxSpendUsd: 0, expectedOutput: 'text', resultFormat: 'text', networkPolicy: 'provider-only', ...patch};
    const file = path.join(root, `${task.taskId}.json`);
    fs.writeFileSync(file, JSON.stringify(task));
    return {task, result: run(env, ['delegate', '--provider', task.provider, '--model', task.model, '--task-file', file, '--json'])};
  };
  return {root, project, run, submit, record: id => fs.readFileSync(path.join(root, 'state', 'runs', id, 'run.json'), 'utf8')};
}

test('harmless settings with secret-like names keep run records readable and unmasked', t => {
  const parent = fs.realpathSync(os.tmpdir());
  for (const env of [
    {CPB_KIT_CREDENTIAL_MODE: 'subscription'}, {GIT_CREDENTIAL_HELPER: 'store'}, {GIT_CREDENTIAL_HELPER: 'osxkeychain'},
    {CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000'}, {MAX_TOKENS: String(new Date().getUTCFullYear())}, {TOKENIZERS_PARALLELISM: 'true'}, {SSH_KEY_DIR: parent},
  ]) {
    const f = fixture(t, 'store');
    const {task, result} = f.submit(env, {instructions: 'Keep 32000 true notes in the store for osxkeychain subscription users.'});
    assert.ok(result.stdout, result.stderr);
    const inspected = f.run(env, ['inspect', task.taskId, '--json']);
    assert.equal(inspected.status, 0, `${JSON.stringify(env)}: ${inspected.stdout}`);
    assert.deepEqual(JSON.parse(inspected.stdout).task, task, JSON.stringify(env));
    assert.equal(f.run(env, ['runs', '--json']).status, 0);
  }
});

test('a genuine short or common-word secret is masked in text but cannot corrupt a record', t => {
  const year = String(new Date().getUTCFullYear());
  for (const value of ['subscription', 'store', 'claude', 'provider-only', 'text', year, 'cafe']) {
    const f = fixture(t);
    const env = {DB_PASSWORD: value};
    const {task} = f.submit(env, {instructions: `The word is ${value}.`});
    const inspected = f.run(env, ['inspect', task.taskId, '--json']);
    assert.equal(inspected.status, 0, `${value}: ${inspected.stdout}`);
    const record = JSON.parse(f.record(task.taskId));
    assert.equal(record.task.instructions, 'The word is [REDACTED].');
    assert.equal(record.task.taskId, task.taskId);
    assert.equal(record.instructionHash, createHash('sha256').update(task.instructions).digest('hex'));
  }
});

test('protocol vocabulary matches the task schema and is only exempt under its own field', () => {
  for (const key of ['provider', 'backend', 'credentialMode', 'resultFormat', 'allowedOperations', 'networkPolicy']) {
    let schema = taskSchema.shape[key];
    while (schema.unwrap && schema.def.type !== 'array') schema = schema.unwrap();
    const values = key === 'networkPolicy' ? schema.def.values : (schema.element ?? schema).options;
    assert.deepEqual([...values].sort(), [...PROTOCOL_VALUES[key]].sort(), key);
  }
  const env = {DB_PASSWORD: 'subscription', OTHER_SECRET: 'read_file'};
  assert.deepEqual(redactWith(env, {credentialMode: 'subscription', note: 'subscription', state: 'subscription', allowedOperations: ['read_file', 'subscription'], list: ['read_file']}),
    {credentialMode: 'subscription', note: '[REDACTED]', state: '[REDACTED]', allowedOperations: ['read_file', '[REDACTED]'], list: ['[REDACTED]']});
});

// Synthetic values in the shapes of real credentials. Assembled at run time so no scanner sees a literal key.
const alnum = 'aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zZ';
const REAL = [
  ['OPENROUTER_API_KEY', 'sk-' + 'or-v1-' + 'a1b2c3d4'.repeat(8)], ['ANTHROPIC_API_KEY', 'sk-' + 'ant-api03-' + alnum], ['OPENAI_API_KEY', 'sk-' + 'proj-' + alnum],
  ['GITHUB_TOKEN', 'gh' + 'p_' + alnum], ['AWS_ACCESS_KEY_ID', 'AK' + 'IA' + 'IOSFODNN7EXAMPLE'], ['AWS_SECRET_ACCESS_KEY', 'wJalrXUtnFEMI/K7MDENG+' + alnum],
  ['HF_TOKEN', 'hf_' + alnum], ['SLACK_BOT_TOKEN', 'xo' + 'xb-1234-' + alnum], ['CLAUDE_CODE_OAUTH_TOKEN', alnum.repeat(2)],
  ['SESSION_TOKEN', randomUUID()], ['SIGNING_KEY', createHash('sha256').update('synthetic').digest('hex')], ['HEX_KEY', '0123456789abcdef0123456789abcdef'],
  ['JWT_TOKEN', `eyJhbGciOiJIUzI1NiJ9.${alnum}.${alnum}`], ['SLASH_SECRET', '/Zm9v+YmFy/' + alnum],
  ['DB_PASSWORD', 'hunter2!'], ['DB_PASSWORD', 'letmein'], ['DB_PASSWORD_PROD', 'letmein'], ['API_KEY_PROD', 'abcdefgh'], ['DB_PASSWORD', '12345678'], ['PIN_SECRET', '4821'],
  // A descriptive name never exempts a value that could be a key.
  ['SSH_KEY_TYPE', alnum], ['CREDENTIAL_MODE', 'aB3dE5gH7jK9'], ['TOKEN_PROVIDER', 'abc123def456'], ['API_KEY_FORMAT', 'abcdefghijklmnopqrstuvwxyzabcd'], ['MAX_TOKENS', '1234567890123456'], ['API_TOKEN_LIMIT', 'a1b2c3d4'],
];

test('real-looking keys, tokens and weak passwords are masked exactly as before the fix', () => {
  for (const [name, secret] of REAL) {
    assert.equal(isSecretVariable(name, secret), true, name);
    const value = {
      plain: secret, sentence: `Use ${secret} now`, embedded: `x${secret}y`, header: `Authorization: Bearer ${secret}`, twice: `${secret} and ${secret}`,
      nested: {list: [secret, {deep: `a=${secret}`}]}, task: {instructions: `do ${secret}`, workspaceRoot: `/work/${secret}/app`, model: secret, correlationId: secret, expectedOutput: secret, readablePaths: [`${secret}.txt`]},
      token: 'anything', api_key: 'anything', password: 'anything', authorization: 'anything', secret: 'anything',
    };
    const actual = redactWith({[name]: secret}, value);
    assert.ok(!JSON.stringify(actual).includes(JSON.stringify(secret).slice(1, -1)), `${name} leaked`);
    assert.deepEqual(actual, legacyRedact({[name]: secret}, value), name);
  }
});

test('key patterns are masked with no matching environment variable, and one value stays secret if any variable makes it so', () => {
  const [router, github] = [REAL[0][1], REAL[3][1]];
  const value = {a: `k ${router}`, b: github, c: `bearer ${alnum}`, provider: router, state: github, workspaceRoot: `/w/${router}`};
  const actual = redactWith({}, value);
  assert.deepEqual(actual, legacyRedact({}, value));
  assert.doesNotMatch(JSON.stringify(actual), new RegExp(`${router}|${github}|${alnum}`));
  assert.equal(redactWith({GIT_CREDENTIAL_HELPER: 'store', DB_PASSWORD: 'store'}, 'in store'), 'in [REDACTED]');
});

test('real secrets stay out of every saved file and CLI output, including error and event paths', t => {
  for (const [name, secret] of [['TEST_SECRET', alnum], ['TEST_TOKEN', randomUUID()], ['DB_PASSWORD', 'letmein9']]) {
    const f = fixture(t);
    const env = {[name]: secret};
    const {task, result} = f.submit(env, {instructions: `Never print ${secret}`, correlationId: `c-${secret}`, expectedOutput: `not ${secret}`});
    const outputs = [result.stdout, result.stderr, ...[['inspect', task.taskId], ['runs'], ['diagnose', task.taskId], ['recovery', task.taskId], ['inspect', task.taskId, '--human']].map(a => { const r = f.run(env, a); return r.stdout + r.stderr; })];
    const dir = path.join(f.root, 'state', 'runs', task.taskId);
    for (const file of fs.readdirSync(dir)) if (fs.statSync(path.join(dir, file)).isFile()) outputs.push(fs.readFileSync(path.join(dir, file), 'utf8'));
    assert.ok(outputs.some(o => o.includes('[REDACTED]')));
    for (const o of outputs) assert.ok(!o.includes(secret), name);
  }
});

test('a task whose masked record could not be read back is refused before any run state exists', t => {
  const f = fixture(t);
  // Each 4-character password becomes a longer marker, so the masked instructions exceed the schema limit.
  const {result} = f.submit({DB_PASSWORD: 'zq9x'}, {instructions: 'zq9x '.repeat(19_000)});
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'RECORD_NOT_STORABLE');
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'state', 'runs')), []);
});
