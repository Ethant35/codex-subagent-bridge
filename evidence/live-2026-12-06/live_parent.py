# Author: Ethan. Live check A: one native Codex parent run per model, one DeepSeek child each.
# Approved 2026-12-06: 2 parent runs, $0.02 child cap each, no retries.
import json, os, shutil, signal, subprocess, sys, tempfile, uuid
from pathlib import Path

repo = Path(sys.argv[1]).resolve()
label, model, effort = sys.argv[2], sys.argv[3], sys.argv[4]
out = repo / 'evidence' / 'live-2026-12-06' / label
if (out / 'ledger.json').exists():
    raise SystemExit('REFUSED: this approved run was already consumed')
out.mkdir(parents=True)
key = os.environ['OPENROUTER_API_KEY']
home = Path.home()
gcfg = home / '.codex' / 'config.toml'
gbefore = gcfg.read_bytes() if gcfg.exists() else None
root = Path(tempfile.mkdtemp(prefix='cpb-live-parent-')).resolve()
cli = repo / 'dist' / 'cli.js'
env = {k: os.environ[k] for k in ['PATH', 'LANG', 'USER', 'LOGNAME', 'TMPDIR'] if k in os.environ}
env.update(HOME=str(home), CPB_HOME=str(root / 'state'), CODEX_HOME=str(root / 'codex'), OPENROUTER_API_KEY=key)
ledger = {'author': 'Ethan', 'label': label, 'parentModel': model, 'parentEffort': effort, 'childModel': 'deepseek/deepseek-v4.1-flash-1017',
          'approvedParentRuns': 1, 'childCapUsd': 0.02, 'retries': 0, 'checks': {}, 'status': 'prepared'}

def clean(s):
    return str(s).replace(key, '[REDACTED]').replace(str(root), '<scratch>').replace(str(home), '<home>')
def save():
    (out / 'ledger.json').write_text(clean(json.dumps(ledger, indent=2)) + '\n')
def cpb(*args, expected=0):
    r = subprocess.run(['node', str(cli), *args, '--json'], env=env, cwd=root, text=True, capture_output=True, timeout=30)
    assert r.returncode == expected, clean(r.stdout + r.stderr)
    return json.loads(r.stdout)

child = None
try:
    ledger['codexVersion'] = subprocess.run(['codex', '--version'], capture_output=True, text=True).stdout.strip()
    project = root / 'project'; project.mkdir()
    nonce = 'live-' + str(uuid.uuid4()); fact = nonce + '\n'; original = 'Original synthetic draft.\n'
    for name, value in [('fact.txt', fact), ('draft.txt', original), ('untouched.txt', 'Not authorized.\n')]:
        (project / name).write_text(value)
    subprocess.run(['git', 'init', '-q', str(project)], check=True)
    assert cpb('connect', '--directory', str(project), '--trust-project')['applied']
    codehome = root / 'codex'; codehome.mkdir(mode=0o700)
    (codehome / 'config.toml').write_text(f'model = "{model}"\nmodel_reasoning_effort = "{effort}"\napproval_policy = "never"\nsandbox_mode = "read-only"\n[projects.{json.dumps(str(project))}]\ntrust_level = "trusted"\n')
    shutil.copyfile(home / '.codex' / 'auth.json', codehome / 'auth.json'); (codehome / 'auth.json').chmod(0o600)
    # A natural request: it names the job, files, model and approved cap, but not the tool flow or result shape.
    prompt = (f'Use the cpb tools to delegate this to a cheap child model. In the project {project}, the child should read fact.txt and draft.txt, '
              'then replace draft.txt with "Reviewed: " followed by the entire contents of fact.txt (including its final newline), change no other file, '
              'and return only the contents of fact.txt. Use model deepseek/deepseek-v4.1-flash-1017, keep the edit for my review before it is applied, '
              'and limit the child to 4 tool steps. I approve a $0.02 spending cap for this one task. Run it once, do not retry, and do not apply or discard '
              'the review. Then reply with PARENT: followed immediately by the child output.')
    (out / 'parent-prompt.txt').write_text(clean(prompt))
    args = ['codex', 'exec', '--ephemeral', '--color', 'never', '--json', '--model', model, '-c', f'model_reasoning_effort="{effort}"',
            '-c', 'mcp_servers.cpb.tools.cpb_run.approval_mode="approve"', '-c', 'mcp_servers.cpb.env_vars=["OPENROUTER_API_KEY","CPB_HOME"]',
            '--sandbox', 'read-only', '--cd', str(project), '--output-last-message', str(root / 'parent.txt'), '-']
    ledger['parentAttempts'] = 1; ledger['status'] = 'running'; save()
    child = subprocess.Popen(args, env=env, cwd=root, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    stdout, stderr = child.communicate(prompt, timeout=300)
    (out / 'parent.jsonl').write_text(clean(stdout)); (out / 'parent.stderr').write_text(clean(stderr)[-4000:])
    (codehome / 'auth.json').unlink(missing_ok=True)
    final = (root / 'parent.txt').read_text() if (root / 'parent.txt').exists() else ''
    (out / 'parent-final.txt').write_text(clean(final))
    items = [json.loads(x) for x in stdout.splitlines() if x.startswith('{')]
    calls = [x['item'] for x in items if x.get('type') == 'item.completed' and x.get('item', {}).get('type') == 'mcp_tool_call']
    ledger['nativeToolCalls'] = [{'tool': c.get('tool'), 'status': c.get('status'), 'error': clean(c.get('error'))[:300] if c.get('error') else None} for c in calls]
    ledger['otherItemTypes'] = sorted({x['item']['type'] for x in items if x.get('type') == 'item.completed'} - {'mcp_tool_call', 'agent_message', 'reasoning'})
    ledger['usage'] = next((x.get('usage') for x in items if x.get('type') == 'turn.completed'), None)
    ledger['checks']['parentExited0'] = child.returncode == 0
    runs = cpb('runs')
    ledger['childRuns'] = len(runs)
    ledger['checks']['exactlyOneChildRun'] = len(runs) == 1
    if runs:
        r = runs[0]; t = r['task']
        ledger.update(runState=r['state'], errorCode=(r.get('error') or {}).get('code'), costCheck=r.get('costCheck'))
        ledger['checks']['awaitingReview'] = r['state'] == 'AWAITING_REVIEW'
        ledger['checks']['boundsHonored'] = t['maxSpendUsd'] == 0.02 and t['maxToolSteps'] == 4 and t.get('reviewBeforeApply') is True and t['writablePaths'] == ['draft.txt']
        ledger['checks']['childOutputExact'] = (r.get('result') or {}).get('output') == fact
        ledger['reportedCostUsd'] = (r.get('result') or {}).get('usage', {}).get('costUsd')
        if r['state'] == 'AWAITING_REVIEW':
            view = cpb('review', r['id'])
            ledger['checks']['proposalExact'] = view['changes'][0]['after'] == 'Reviewed: ' + fact
            cpb('discard', r['id'])  # synthetic project; nothing to keep
    ledger['checks']['parentConsumedResult'] = nonce in final
    ledger['checks']['projectUnchanged'] = (project / 'draft.txt').read_text() == original and (project / 'untouched.txt').read_text() == 'Not authorized.\n'
    ledger['status'] = 'passed' if all(ledger['checks'].values()) else 'failed'
except BaseException as e:
    ledger['status'] = 'stopped'; ledger['failure'] = clean(e)[:1000]
finally:
    if child is not None and child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
    (root / 'codex' / 'auth.json').unlink(missing_ok=True)
    ledger['globalCodexConfigUnchanged'] = (gcfg.read_bytes() if gcfg.exists() else None) == gbefore
    save(); shutil.rmtree(root, ignore_errors=True)
    print(clean(json.dumps({k: ledger.get(k) for k in ['label', 'status', 'nativeToolCalls', 'runState', 'errorCode', 'reportedCostUsd', 'costCheck', 'checks', 'failure']}, indent=1)))
