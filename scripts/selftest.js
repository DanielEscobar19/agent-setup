#!/usr/bin/env node
// Self-test for the helper scripts. Runs entirely in a temp directory; touches no real config.
//   node scripts/selftest.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-setup-test-'));
const run = (script, args, input, env) =>
  spawnSync('node', [path.join(root, script), ...args], { input, env: { ...process.env, ...env }, encoding: 'utf8' });
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ' -> ' + detail}`);
  if (!ok) failed++;
}

// Every shipped JSON file parses
const jsonFiles = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith('.json')) jsonFiles.push(p);
  }
})(root);
const bad = jsonFiles.filter((f) => { try { read(f); return false; } catch { return true; } });
check(`all ${jsonFiles.length} JSON files parse`, bad.length === 0, bad.join(', '));

// Files the setup references must exist (catches e.g. a gitignored template)
const cat = read(path.join(root, 'claude', 'plugins', 'catalog.json'));
const refs = [
  ...cat.optionalHooks.flatMap((h) => [h.file, ...(h.scripts || [])]),
  ...cat.optionalSkills.map((s) => s.dir),
  ...cat.extras.flatMap((e) => [...(e.files || []), e.file, e.dir].filter(Boolean)),
];
const missing = refs.filter((r) => !fs.existsSync(path.join(root, r)));
check('every file in catalog.json exists', missing.length === 0, missing.join(', '));
const ignored = spawnSync('git', ['check-ignore', ...refs], { cwd: root, encoding: 'utf8' }).stdout.trim();
check('no catalog file is git-ignored', ignored === '', ignored);

// generated files are in sync with shared/
const build = run('scripts/build.js', ['--check']);
check('generated files are up to date (node scripts/build.js)', build.status === 0, build.stderr.trim());
const cop = path.join(root, 'copilot', 'templates', 'agents');
const badAgents = fs.readdirSync(cop).filter((n) => !/^---\nname: [\w-]+\ndescription: ".+"\ntools: \[.*\]\n---\n/.test(fs.readFileSync(path.join(cop, n), 'utf8').replace(/\r\n/g, '\n')));
const cdx = path.join(root, 'codex', 'templates', 'agents');
const badCodex = fs.readdirSync(cdx).filter((n) => { const t = fs.readFileSync(path.join(cdx, n), 'utf8'); return !/^name = ".+"$/m.test(t) || !/^description = ".+"$/m.test(t) || !/^developer_instructions = ".+"$/m.test(t); });
check('codex agents have required TOML fields', badCodex.length === 0, badCodex.join(', '));
check('copilot instruction skeleton exists', fs.existsSync(path.join(root, 'copilot', 'templates', 'instructions', '_skeleton.instructions.md')));
check('copilot agents have valid frontmatter', badAgents.length === 0, badAgents.join(', '));

// merge-settings: add, idempotent, conflict kept, placeholder error
const ws = path.join(tmp, 'ws', '.claude');
fs.mkdirSync(ws, { recursive: true });
const target = path.join(ws, 'settings.json');
fs.writeFileSync(target, JSON.stringify({ model: 'opus' }));
const hooksSrc = path.join(root, 'claude', 'hooks', 'qmd-tracking.json');
let r = run('scripts/merge-settings.js', ['--target', target, '--source', hooksSrc]);
check('merge adds hooks', r.status === 0 && read(target).hooks?.Stop?.length === 1, r.stderr);
r = run('scripts/merge-settings.js', ['--target', target, '--source', hooksSrc]);
check('merge is idempotent', JSON.parse(r.stdout).changed === false);
check('_note keys are stripped', !fs.readFileSync(target, 'utf8').includes('_note'));
r = run('scripts/merge-settings.js', ['--target', target, '--source', path.join(root, 'claude', 'global', 'settings.base.json')]);
const out = JSON.parse(r.stdout);
check('scalar conflict is kept and reported', read(target).model === 'opus' && out.conflicts.some((c) => c.startsWith('model')));
fs.writeFileSync(path.join(tmp, 'ph.json'), JSON.stringify({ x: '<MISSING_VAR>' }));
r = run('scripts/merge-settings.js', ['--target', target, '--source', path.join(tmp, 'ph.json')]);
check('unresolved placeholder exits 2', r.status === 2);
const perm = path.join(ws, 'settings.local.json');
r = run('scripts/merge-settings.js', ['--target', perm, '--source', path.join(root, 'claude', 'templates', 'permissions.local.json')]);
check('permissions snippet merges', r.status === 0 && read(perm).permissions.allow.length > 0, r.stderr);

// manifest
const manifestEnv = { CLAUDE_SETUP_MANIFEST: path.join(tmp, 'm.json') };
run('scripts/manifest.js', ['add', 'qmd', '--kind', 'plugin'], '', manifestEnv);
check('manifest has installed item', run('scripts/manifest.js', ['has', 'qmd'], '', manifestEnv).status === 0);
check('manifest lacks other item', run('scripts/manifest.js', ['has', 'nope'], '', manifestEnv).status === 1);
const st = JSON.parse(run('scripts/manifest.js', ['status'], '', manifestEnv).stdout || '{}');
check('manifest status reports installed item', Array.isArray(st.items) && st.items.some((i) => i.id === 'qmd'));
const rootCommit = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim().split('\n')[0];
if (rootCommit) {
  fs.writeFileSync(manifestEnv.CLAUDE_SETUP_MANIFEST, JSON.stringify({ installed: { old: { kind: 'item', commit: rootCommit } } }));
  const old = JSON.parse(run('scripts/manifest.js', ['status'], '', manifestEnv).stdout).items[0];
  check('manifest status detects outdated item', old.upToDate === false);
}

// hook scripts
r = run('scripts/hooks/block-claude-in-commits.js', [], JSON.stringify({ tool_input: { command: 'git commit -m "by Claude"' } }));
check('commit guard denies Claude mention', r.stdout.includes('"deny"'));
r = run('scripts/hooks/block-claude-in-commits.js', [], JSON.stringify({ tool_input: { command: 'git commit -m fix' } }));
check('commit guard allows clean commit', r.stdout.trim() === '');
fs.writeFileSync(path.join(ws, 'qmd-map.json'), JSON.stringify({ 'my-api': 'my-api' }));
const hookEnv = { CLAUDE_PROJECT_DIR: path.join(tmp, 'ws') };
run('scripts/hooks/qmd-hook.js', ['mark'], JSON.stringify({ tool_input: { file_path: 'C:\\x\\My-Api\\a.cs' } }), hookEnv);
check('qmd-hook marks owning collection dirty', fs.existsSync(path.join(ws, '.qmd-dirty-my-api')));
run('scripts/hooks/qmd-hook.js', ['mark'], JSON.stringify({ tool_input: { file_path: '/x/other/a.cs' } }), hookEnv);
check('qmd-hook ignores unmapped files', fs.readdirSync(ws).filter((f) => f.startsWith('.qmd-dirty')).length === 1);
// require-review: blocks unreviewed code, accepts reviewed code, never loops, ignores docs and untouched repos
{
  const rws = path.join(tmp, 'rws');
  const repo = path.join(rws, 'app');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).stdout;
  const set = (f, t) => fs.writeFileSync(path.join(repo, f), t);
  git('init', '-q'); set('a.js', '1\n'); git('add', '-A'); git('commit', '-qm', 'init');
  set('dirty.js', 'left over from before the session\n');
  const session = `selftest-${process.pid}-${Date.now()}`;
  const hook = (event, extra) => run('scripts/hooks/require-review.js', [], JSON.stringify({ hook_event_name: event, session_id: session, ...extra }), { CLAUDE_PROJECT_DIR: rws }).stdout;
  const blocks = (extra) => hook('Stop', extra).includes('"block"');
  const review = (type, id, during, says = '**Verdict: Ready.** Nothing blocking.') => { hook('SubagentStart', { agent_type: type, agent_id: id }); if (during) during(); hook('SubagentStop', { agent_type: type, agent_id: id, last_assistant_message: says }); };

  hook('UserPromptSubmit');
  check('require-review ignores changes made before the session', !blocks());
  set('notes.md', 'docs\n');
  check('require-review checks markdown', blocks());
  set('a.js', '2\n');
  check('require-review blocks unreviewed code', blocks());
  const again = hook('Stop', { stop_hook_active: true });
  check('require-review blocks a state once, then warns', !again.includes('"block"') && again.includes('systemMessage'));
  set('a.js', '3\n');
  review('mid', 'm1');
  check('require-review does not count other agents', blocks());
  check('require-review waits for a background reviewer', hook('Stop', { background_tasks: [{ type: 'subagent', agent_type: 'reviewer', status: 'running' }] }).trim() === '');
  review('reviewer', 'r1');
  check('require-review accepts reviewed code', !blocks());
  const staged = git('diff', '--cached', '--name-only').trim();
  git('add', 'a.js', 'dirty.js'); git('commit', '-qm', 'reviewed');
  check('require-review accepts committing reviewed code', !blocks() && staged === '');
  set('new.js', 'untracked\n');
  check('require-review blocks edits made after the review', blocks());
  review('reviewer', 'r2', () => set('new.js', 'changed during review\n'));
  check('require-review rejects edits made during the review', blocks());
  review('reviewer', 'r3');
  const results = [1, 2, 3, 4, 5].map((n) => { set('a.js', `loop ${n}\n`); return blocks(); });
  check('require-review stops blocking after 3 tries', results.join() === 'true,true,true,false,false', results.join());
  const edit = (text) => set('a.js', `${text}\n`);
  const approve = (id) => review('reviewer', id);
  approve('v0');
  const verdicts = ['### Verdict: **Needs changes**', 'Verdict: Ready once the bug is fixed', 'Looks ready to me', 'Verdict: Ready\nOn reflection:\nVerdict: Needs changes', ''];
  verdicts.forEach((text, i) => {
    edit(`verdict ${i}`);
    review('reviewer', `v${i + 1}`, null, text);
    check(`require-review does not approve verdict case ${i + 1}`, blocks());
    approve(`ok${i}`);
  });
  review('reviewer', 'revoke', null, 'Verdict: Needs changes');
  check('require-review lets a later rejection withdraw approval', blocks());
  approve('restore');
  check('require-review accepts a later approval', !blocks());
  set('requirements.txt', 'left-pad\n');
  check('require-review checks .txt files', blocks());
  approve('r4');
  // edits made while Claude is idle
  check('require-review is clean before the idle tests', !blocks());
  edit('edited by the user');
  hook('UserPromptSubmit');
  check('require-review accepts edits made while Claude was idle', !blocks());
  edit('interrupted turn edit'); // no Stop since the last prompt
  hook('UserPromptSubmit');
  edit('interrupted turn edit 2');
  hook('UserPromptSubmit');
  check('require-review keeps edits from an interrupted turn', blocks());
  approve('r5');
  blocks({ background_tasks: [{ type: 'subagent', agent_type: 'mid', status: 'running' }] });
  edit('written by a background agent');
  hook('UserPromptSubmit');
  check('require-review keeps edits made by background work', blocks());
  approve('r6');
  edit('unreviewed');
  blocks(); blocks();
  set('b.js', 'user edit on top\n');
  hook('UserPromptSubmit');
  check('require-review does not forgive unreviewed code after a user edit', blocks());
  approve('r7');
  check('require-review is clean before the repo tests', !blocks());
  // nested repos and worktrees
  const deep = path.join(rws, 'group', 'team', 'svc');
  fs.mkdirSync(deep, { recursive: true });
  spawnSync('git', ['-C', deep, 'init', '-q']);
  fs.writeFileSync(path.join(deep, 'x.js'), '1\n');
  check('require-review checks nested repos', blocks());
  fs.rmSync(path.join(rws, 'group'), { recursive: true, force: true });
  const wt = path.join(tmp, 'outside-wt');
  git('worktree', 'add', '-q', '-b', 'wt', wt);
  const inWt = (...a) => spawnSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a]);
  check('require-review ignores an unchanged new worktree', !blocks());
  fs.writeFileSync(path.join(wt, 'w.js'), '1\n');
  inWt('add', '-A'); inWt('commit', '-qm', 'in worktree');
  check('require-review sees commits in a new linked worktree', blocks());
  approve('r8');
  git('add', '-A'); git('commit', '-qm', 'sync main');
  check('require-review is clean after the worktree review', !blocks());
  review('reviewer', 'nv', () => {}, 'Verdict: Not verified');
  // git-ignored files and agent setup
  const put = (base, f, t) => { fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true }); fs.writeFileSync(path.join(base, f), t); };
  approve('i0');
  put(repo, '.git/info/exclude', ['.env', 'CLAUDE.md', 'AGENTS.md', '.claude/', '.codex/', '.github/', 'local/', 'storybook-static/', '.astro/', 'generated/', 'node_modules/', '*.log', ''].join('\n'));
  put(repo, 'pkg/code.js', '1\n'); // a folder with real code, so an ignored file inside it is listed by name
  approve('i-base');
  check('require-review is clean before the ignored-file tests', !blocks());
  edit('not verified');
  review('reviewer', 'nv2', null, 'No blocking findings.\nVerdict: Not verified');
  check('require-review does not approve "Not verified"', blocks());
  approve('i1');
  const expect = (name, base, f, wanted, text = `${f} ${wanted}\n`) => {
    put(base, f, text);
    const out = hook('Stop');
    // A skipped file must give no output at all: after the block limit the hook only warns, which is not a skip.
    check(`require-review ${wanted ? 'checks' : 'skips'} ${name}`, wanted ? out.includes('"block"') && out.includes(path.basename(f)) : out.trim() === '', out);
    approve(`after-${name}`); // so one failure doesn't leak into the next case
  };
  // ignored agent files are checked
  const marker = 'selftest-private-value';
  expect('an ignored repo CLAUDE.md', repo, 'CLAUDE.md', true, marker);
  const states = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('claude-review-state-v3-')).map((n) => fs.readFileSync(path.join(os.tmpdir(), n), 'utf8'));
  check('require-review keeps no ignored file content', states.length > 0 && !states.some((s) => s.includes(marker))
    && spawnSync('git', ['-C', repo, 'cat-file', '--batch-check', '--batch-all-objects'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(' blob '))
      .every((l) => !spawnSync('git', ['-C', repo, 'cat-file', 'blob', l.split(' ')[0]], { encoding: 'utf8' }).stdout.includes(marker)));
  fs.rmSync(path.join(repo, 'CLAUDE.md'));
  check('require-review checks deleting an ignored agent file', blocks());
  approve('i2');
  expect('an ignored AGENTS.md in a subfolder', repo, 'pkg/AGENTS.md', true);
  expect('a repo agent definition', repo, '.claude/agents/x.md', true);
  expect('a repo Codex agent', repo, '.codex/agents/x.toml', true);
  expect('ignored Copilot instructions', repo, '.github/copilot-instructions.md', true);
  expect('an ignored Copilot agent', repo, '.github/agents/x.agent.md', true);
  expect('workspace CLAUDE.md', rws, 'CLAUDE.md', true);
  expect('a workspace agent file', rws, '.claude/agents/x.md', true);
  expect('a workspace hook script', rws, '.claude/scripts/x.js', true);
  // everything else git ignores is not
  expect('an ignored env file', repo, '.env', false);
  expect('a file in an ignored folder', repo, 'local/deep/config.json', false);
  expect('ignored Storybook output', repo, 'storybook-static/assets/a.js', false);
  expect('ignored dev server files', repo, '.astro/dev.json', false);
  expect('ignored generated exports', repo, 'generated/openapi.json', false);
  expect('ignored dependencies', repo, 'node_modules/p/index.js', false);
  expect('instruction files inside dependencies', repo, 'node_modules/p/CLAUDE.md', false);
  expect('other ignored files under .github', repo, '.github/cache.json', false);
  expect('ignored logs', repo, 'debug.log', false);
  expect('logs inside an agent folder', repo, '.claude/hook.log', false);
  expect('the workspace backlog', rws, '.claude/plans/backlog.md', false);
  expect('settings.local.json', rws, '.claude/settings.local.json', false);
  expect('QMD markers', rws, '.claude/.qmd-dirty-app', false);
  for (let i = 0; i < 520; i++) put(repo, `storybook-static/many/${i}.js`, '1\n');
  const quiet = hook('Stop');
  check('require-review does not count other ignored files toward the limit', quiet.trim() === '', quiet);
  // failures are visible
  fs.mkdirSync(path.join(rws, 'broken', '.git'), { recursive: true });
  fs.writeFileSync(path.join(rws, 'broken', '.git', 'HEAD'), 'garbage');
  check('require-review warns when a repo cannot be checked', hook('Stop').includes('could not check broken'));
  fs.rmSync(path.join(rws, 'broken'), { recursive: true, force: true });
  check('require-review fails open on bad input', run('scripts/hooks/require-review.js', [], 'not json').status === 0);
  r = run('scripts/merge-settings.js', ['--target', path.join(tmp, 'rr.json'), '--source', path.join(root, 'claude', 'hooks', 'require-review.json')]);
  check('require-review snippet merges', r.status === 0 && Object.keys(read(path.join(tmp, 'rr.json')).hooks).length === 5, r.stderr);
}
{
  const mws = path.join(tmp, 'mws');
  const repo = path.join(mws, 'app');
  fs.mkdirSync(repo, { recursive: true });
  const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
  const git = gitIn(repo);
  git('init', '-q'); fs.writeFileSync(path.join(repo, 'a.js'), '1\n'); git('add', '-A'); git('commit', '-qm', 'init');
  const hook = (event, extra) => run('scripts/hooks/require-review.js', [], JSON.stringify({ hook_event_name: event, session_id: path.basename(tmp), ...extra }), { CLAUDE_PROJECT_DIR: mws }).stdout;
  hook('UserPromptSubmit');
  const wt = path.join(tmp, 'merge-wt');
  git('worktree', 'add', '-q', '-b', 'feature', wt);
  fs.writeFileSync(path.join(wt, 'w.js'), '1\n'); gitIn(wt)('add', '-A'); gitIn(wt)('commit', '-qm', 'work');
  hook('SubagentStart', { agent_type: 'reviewer', agent_id: 'm' });
  hook('SubagentStop', { agent_type: 'reviewer', agent_id: 'm', last_assistant_message: 'Verdict: Ready' });
  git('merge', '-q', '--ff-only', 'feature');
  check('require-review accepts merging approved work', !hook('Stop').includes('"block"'));
}
// require-review: reports sent through SubagentHandback (auto mode), and code received from the remote
{
  const hws = path.join(tmp, 'hws');
  const repo = path.join(hws, 'app');
  const remote = path.join(tmp, 'remote.git');
  const mate = path.join(tmp, 'mate');
  const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
  const write = (base, f, t) => { fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true }); fs.writeFileSync(path.join(base, f), t); };
  const git = gitIn(repo);
  const team = gitIn(mate);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  spawnSync('git', ['clone', '-q', remote, mate]);
  team('checkout', '-q', '-b', 'main');
  const publish = (files) => { for (const [f, t] of Object.entries(files)) write(mate, f, t); team('add', '-A'); team('commit', '-qm', 'team work'); team('push', '-q', 'origin', 'main'); };
  publish({ 'a.js': 'a1\n', 'shared.js': 'one\ntwo\nthree\n' });
  fs.mkdirSync(hws);
  spawnSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', remote, repo]);
  let n = 0;
  const session = () => `${path.basename(tmp)}-h${n}`;
  const hook = (event, extra) => run('scripts/hooks/require-review.js', [], JSON.stringify({ hook_event_name: event, session_id: session(), ...extra }), { CLAUDE_PROJECT_DIR: hws }).stdout;
  const stop = () => hook('Stop');
  const fresh = () => { n++; hook('SessionStart'); };
  // handback reports
  const transcript = path.join(tmp, 'agent.jsonl');
  const entry = (type, content) => JSON.stringify({ type, message: { content } });
  const handback = (message, error) => [
    entry('user', 'Review the change'),
    entry('assistant', [{ type: 'tool_use', id: 'h1', name: 'SubagentHandback', input: { message } }]),
    entry('user', [{ type: 'tool_result', tool_use_id: 'h1', content: 'delivered', ...(error ? { is_error: true } : {}) }]),
  ];
  const viaHandback = (lines, extra) => {
    fs.writeFileSync(transcript, lines.join('\n') + '\n');
    hook('SubagentStart', { agent_type: 'reviewer', agent_id: 'h' });
    return hook('SubagentStop', { agent_type: 'reviewer', agent_id: 'h', agent_transcript_path: transcript, ...extra });
  };
  const handbackCase = (name, approved, lines, extra) => {
    fresh();
    write(repo, 'a.js', `${name}\n`);
    viaHandback(lines, extra);
    const out = stop();
    check(`require-review ${name}`, approved ? out.trim() === '' : out.includes('"block"'), out);
    git('checkout', '-q', '--', '.');
  };
  handbackCase('accepts Ready sent through SubagentHandback', true, handback('All good.\n\nVerdict: Ready'));
  handbackCase('accepts handback when the final message has no verdict', true, handback('Verdict: Ready'), { last_assistant_message: 'I sent my report.' });
  handbackCase('rejects Needs changes sent through SubagentHandback', false, handback('A bug.\n\nVerdict: Needs changes'));
  handbackCase('ignores a handback that was refused', false, handback('Verdict: Ready', true));
  handbackCase('ignores a handback from before a new request', false, [...handback('Verdict: Ready'), entry('user', 'Now review the second change')]);
  handbackCase('prefers a verdict in the final message', false, handback('Verdict: Ready'), { last_assistant_message: 'On reflection.\nVerdict: Needs changes' });
  fresh();
  write(repo, 'a.js', 'unreadable\n');
  const unread = viaHandback([entry('user', 'Review the change')]);
  check('require-review says when it cannot read a report', unread.includes('could not read') && stop().includes('"block"'), unread);
  git('checkout', '-q', '--', '.');
  // code received from the remote
  const quiet = (name) => { const out = stop(); check(`require-review ${name}`, out.trim() === '', out); };
  const flagged = (name, wanted, unwanted = []) => {
    const out = stop();
    check(`require-review ${name}`, out.includes('"block"') && wanted.every((f) => out.includes(f)) && unwanted.every((f) => !out.includes(f)), out);
  };
  fresh();
  publish({ 'a.js': 'a2\n', 'pulled.js': 'new\n' });
  git('pull', '-q', 'origin', 'main');
  quiet('accepts code pulled from the remote main branch');
  publish({ 'a.js': 'a3\n' });
  git('fetch', '-q');
  quiet('stays quiet when the remote moves ahead without a pull');
  write(repo, 'pulled.js', 'my edit\n');
  flagged('checks an edit to a pulled file', ['app/pulled.js'], ['app/a.js']);
  git('checkout', '-q', '--', '.');
  git('pull', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'feature');
  write(repo, 'shared.js', 'mine\ntwo\nthree\n'); git('add', '-A'); git('commit', '-qm', 'feature work');
  fresh();
  write(repo, 'shared.js', 'one\ntwo\nthree\n');
  flagged('checks undoing branch work when nothing was pulled', ['app/shared.js']);
  git('checkout', '-q', '--', '.');
  publish({ 'shared.js': 'one\ntwo\ntheirs\n', 'other.js': 'theirs\n' });
  git('fetch', '-q');
  git('merge', '-q', '--no-edit', 'origin/main');
  flagged('checks files that mix a merge with branch work', ['app/shared.js'], ['app/other.js']);
  fresh();
  write(repo, 'local.js', 'committed but never pushed\n'); git('add', '-A'); git('commit', '-qm', 'local only');
  flagged('checks local commits', ['app/local.js']);
  // other remote branches: only other people's unchanged commits are accepted
  git('config', 'user.email', 'me@example.invalid');
  const me = ['-c', 'user.email=me@example.invalid'];
  const branchOnRemote = (branch, files, who = []) => { // someone pushes a new branch off main
    team('checkout', '-q', '-B', branch, 'main');
    for (const [f, t] of Object.entries(files)) write(mate, f, t);
    team('add', '-A'); team(...who, 'commit', '-qm', branch); team('push', '-q', 'origin', branch);
  };
  const onMain = () => { git('checkout', '-q', '--', '.'); git('checkout', '-q', '-B', 'work', 'origin/main'); fresh(); };
  onMain();
  branchOnRemote('theirs', { 'theirs.js': '1\n', 'a.js': 'their a\n' });
  git('fetch', '-q'); git('merge', '-q', '--ff-only', 'origin/theirs');
  quiet('accepts a teammate\'s work pulled from another branch');
  write(repo, 'theirs.js', 'my edit\n');
  flagged('checks an edit to a teammate\'s file', ['app/theirs.js'], ['app/a.js']);
  onMain();
  write(repo, 'pushed.js', 'mine\n'); git('add', '-A'); git(...me, 'commit', '-qm', 'mine'); git('push', '-q', 'origin', 'HEAD:refs/heads/my-feature');
  flagged('checks my commits after pushing them to a feature branch', ['app/pushed.js']);
  onMain();
  branchOnRemote('mine-elsewhere', { 'laptop.js': '1\n' }, me);
  git('fetch', '-q'); git('merge', '-q', '--ff-only', 'origin/mine-elsewhere');
  flagged('checks my own commits made on another computer', ['app/laptop.js']);
  onMain();
  branchOnRemote('both', { 'first.js': 'theirs\n' });
  write(mate, 'first.js', 'then mine\n'); write(mate, 'second.js', 'mine\n'); team('add', '-A'); team(...me, 'commit', '-qm', 'mine on top');
  write(mate, 'third.js', 'theirs\n'); team('add', '-A'); team('commit', '-qm', 'theirs again'); team('push', '-q', 'origin', 'both');
  git('fetch', '-q'); git('merge', '-q', '--ff-only', 'origin/both');
  flagged('checks files I changed on a shared feature branch', ['app/first.js', 'app/second.js'], ['app/third.js']);
  onMain();
  write(repo, 'shared.js', 'mine\ntwo\ntheirs\n'); git('add', '-A'); git(...me, 'commit', '-qm', 'my branch work');
  fresh();
  branchOnRemote('overlap', { 'shared.js': 'one\ntwo\ntheir change\n', 'only-theirs.js': '1\n' });
  git('fetch', '-q'); git(...me, 'merge', '-q', '--no-edit', '-X', 'theirs', 'origin/overlap');
  write(repo, 'shared.js', 'mine\ntwo\ntheir change\n'); git('add', '-A'); git(...me, 'commit', '-qm', 'resolve', '--allow-empty');
  flagged('checks a teammate merge that mixes with my work', ['app/shared.js'], ['app/only-theirs.js']);
  onMain();
  branchOnRemote('picked', { 'picked.js': '1\n' });
  git('fetch', '-q'); git(...me, 'cherry-pick', 'origin/picked');
  flagged('checks a commit that is only local, whoever wrote it', ['app/picked.js']);
}
// commit guard works in tools that can't filter by command (Codex, Copilot) and recognises other AI attributions
r = run('scripts/hooks/block-claude-in-commits.js', [], JSON.stringify({ tool_input: { command: 'git status # mentions claude' } }));
check('commit guard ignores non-commit commands', r.stdout.trim() === '');
r = run('scripts/hooks/block-claude-in-commits.js', [], JSON.stringify({ tool_input: { command: 'git commit -m "x Co-authored-by: Codex <noreply@openai.com>"' } }));
check('commit guard denies Codex co-author line', r.stdout.includes('"deny"'));
r = run('scripts/hooks/block-claude-in-commits.js', [], JSON.stringify({ tool_name: 'terminal', tool_input: { input: 'git commit -m "by Claude"' } }));
check('commit guard handles unknown tool_input shape', r.stdout.includes('"deny"'));
// qmd-hook: Codex layout (apply_patch text, config found next to the script, no CLAUDE_PROJECT_DIR)
const cws = path.join(tmp, 'cws', '.codex');
fs.mkdirSync(path.join(cws, 'hooks'), { recursive: true });
fs.copyFileSync(path.join(root, 'scripts', 'hooks', 'qmd-hook.js'), path.join(cws, 'hooks', 'qmd-hook.js'));
fs.writeFileSync(path.join(cws, 'qmd-map.json'), JSON.stringify({ 'my-api': 'my-api' }));
const cq = (ev) => spawnSync('node', [path.join(cws, 'hooks', 'qmd-hook.js'), 'mark'], { input: JSON.stringify(ev), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
cq({ tool_name: 'apply_patch', cwd: 'C:/ws', tool_input: { command: '*** Begin Patch *** Update File: my-api/src/a.ts *** End Patch' } });
check('qmd-hook marks collection from a Codex apply_patch', fs.existsSync(path.join(cws, '.qmd-dirty-my-api')));
fs.rmSync(path.join(cws, '.qmd-dirty-my-api'));
cq({ tool_name: 'Read', tool_input: { file_path: '/x/my-api/a.ts' } });
check('qmd-hook ignores non-edit tools', !fs.existsSync(path.join(cws, '.qmd-dirty-my-api')));
cq({ tool_name: 'Edit', cwd: '/x/my-api', tool_input: { file_path: 'src/b.ts' } });
check('qmd-hook uses cwd for relative edit paths', fs.existsSync(path.join(cws, '.qmd-dirty-my-api')));
// codex-models: inserts, is idempotent, reads back, rejects unknown models
const ma = path.join(tmp, 'agents');
fs.mkdirSync(ma);
for (const f of fs.readdirSync(cdx)) fs.copyFileSync(path.join(cdx, f), path.join(ma, f));
const mh = { CODEX_HOME: path.join(tmp, 'codexhome') };
fs.mkdirSync(mh.CODEX_HOME);
fs.writeFileSync(path.join(mh.CODEX_HOME, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'm-fast', visibility: 'list' }, { slug: 'm-mid', visibility: 'list' }, { slug: 'm-deep', visibility: 'list' }, { slug: 'm-hidden', visibility: 'hide' }] }));
const mArgs = ['apply', '--dir', ma, '--fast', 'm-fast', '--balanced', 'm-mid', '--deep', 'm-deep'];
r = run('scripts/codex-models.js', mArgs, '', mh);
check('codex-models applies a model per tier', r.status === 0 && JSON.parse(r.stdout).changed.length === fs.readdirSync(cdx).length, r.stderr);
check('codex-models is idempotent', JSON.parse(run('scripts/codex-models.js', mArgs, '', mh).stdout).changed.length === 0);
check('codex-models reads the mapping back', run('scripts/codex-models.js', ['read', '--dir', ma], '', mh).stdout.trim() === JSON.stringify({ fast: 'm-fast', balanced: 'm-mid', deep: 'm-deep' }));
check('codex-models rejects unavailable or hidden models', run('scripts/codex-models.js', ['apply', '--dir', ma, '--fast', 'm-hidden'], '', mh).status === 2);
check('codex-models keeps one model line per agent', fs.readdirSync(ma).every((n) => (fs.readFileSync(path.join(ma, n), 'utf8').match(/^model\s*=/gm) || []).length === 1));
// hook snippets: Codex ones merge with a placeholder var; Copilot ones are flat per-hook files
for (const f of fs.readdirSync(path.join(root, 'codex', 'hooks'))) {
  const t = path.join(tmp, 'codex-hooks.json');
  r = run('scripts/merge-settings.js', ['--target', t, '--source', path.join(root, 'codex', 'hooks', f), '--var', 'WS=C:/ws']);
  check('codex hook ' + f + ' merges', r.status === 0, r.stderr);
}
check('codex hooks.json has all events', ['PreToolUse', 'PostToolUse', 'Stop', 'SessionStart'].every((e) => read(path.join(tmp, 'codex-hooks.json')).hooks[e]));
const badCop = fs.readdirSync(path.join(root, 'copilot', 'hooks')).filter((f) => !Object.values(read(path.join(root, 'copilot', 'hooks', f)).hooks).every((arr) => arr.every((h) => h.type === 'command' && h.command.includes('<WS>'))));
check('copilot hook files are flat command entries', badCop.length === 0, badCop.join(', '));
const rules = fs.readFileSync(path.join(root, 'codex', 'templates', 'default.rules'), 'utf8');
check('codex rules template only allows read-only git', /prefix_rule/.test(rules) && !/"(push|commit|reset|checkout)"/.test(rules));
check('backlog reminder emits systemMessage', run('scripts/hooks/backlog-reminder.js', []).stdout.includes('systemMessage'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
