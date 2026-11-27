#!/usr/bin/env node
// Claude Code hook: when files changed and no reviewer has approved that exact content, send Claude back to get
// a review before it ends its turn. One script handles every event, chosen by hook_event_name:
//   SessionStart / UserPromptSubmit  remember the starting content; accept edits made while Claude was idle
//   SubagentStart / SubagentStop     remember what a reviewer saw; approve it only on "Verdict: Ready"
//   Stop                             block if the content differs from what was approved
// Optional argv: names of the agents that count as reviewers (default: reviewer).
//
// Code that arrived from a shared remote branch (main, master, dev, develop, or the remote's HEAD) during the
// session and is unchanged since is not counted. Nor is other people's unchanged work from any other remote branch.
// Checked:
//  - git repos at or under the workspace root (MAX_DEPTH folders deep) and their linked worktrees, compared as
//    git tree content (uncommitted and untracked files included). Edits by subagents or shell commands count,
//    and committing reviewed content does not.
//  - git-ignored agent files in those repos (AGENT_FILE): instruction files and agent setup folders, which are
//    often kept local. Only a fingerprint of them is kept.
//  - the workspace's own agent setup when it is outside any repo: CLAUDE.md, AGENTS.md and .claude/.
// Not checked: every other file git ignores (dependencies, build output, .env, ...), plan/backlog folders (they
// are updated after a review) and files Claude Code or other hooks write by themselves.
// It does not judge how good a review was. It blocks each unapproved state once, and at most MAX_BLOCKS times
// between approvals. It fails open, with a visible warning when it can tell that a check failed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const MAX_BLOCKS = 3;
const MAX_DEPTH = 4;
const MAX_IGNORED_FILES = 500; // per repo
const MAX_HASHED_BYTES = 1 << 20; // larger ignored files are compared by size and modification time
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', '.venv', 'venv', 'dist', 'build', 'target']);
// The only git-ignored files that are checked.
const AGENT_FILE = /(^|\/)(CLAUDE(\.local)?\.md|AGENTS(\.override)?\.md)$|(^|\/)\.(claude|codex|agents)(\/|$)|(^|\/)\.github\/(copilot-instructions\.md$|(agents|instructions|prompts|hooks|skills)(\/|$))/i;
const NOT_WALKED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'logs', 'tmp']); // inside agent folders
const NOISE_FILE = /\.(log|tmp|swp|pyc|tsbuildinfo)$|(^|\/)(\.DS_Store|Thumbs\.db|\.eslintcache|\.coverage)$/i;
const NOT_CHECKED = /(^|\/)(\.superpowers|\.(claude|codex|github)\/plans|\.claude\/(worktrees|projects))(\/|$)|(^|\/)\.claude\/settings\.local\.json$|(^|\/)\.qmd-dirty|\.bak-\d+$/i;
const deadline = Date.now() + 45000; // stay under the hook timeout so a slow check can still warn
const failures = new Set();
const reviewers = process.argv.length > 2 ? process.argv.slice(2) : ['reviewer'];

function git(repo, args, env) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('ran out of time');
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout, env: { ...process.env, ...env }, maxBuffer: 1 << 26 }).replace(/\n$/, '');
}

// The same folder can be spelled several ways (short names, links, letter case).
const canonical = (dir) => { try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } };

function findRepos(root) {
  const found = new Set();
  (function walk(dir, depth) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { failures.add(dir); return; }
    if (entries.some((e) => e.name === '.git')) found.add(canonical(dir));
    if (depth < MAX_DEPTH) for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1);
  })(root, 0);
  // Linked worktrees can live anywhere, including hidden or skipped folders.
  for (const repo of [...found]) {
    try {
      for (const line of git(repo, ['worktree', 'list', '--porcelain']).split('\n')) {
        if (line.startsWith('worktree ') && fs.existsSync(path.join(line.slice(9), '.git'))) found.add(canonical(line.slice(9)));
      }
    } catch { failures.add(repo); }
  }
  return [...found];
}

const commonDirs = new Map(); // asked often, and each git call is slow on some machines
function commonDir(repo) {
  if (!commonDirs.has(repo)) commonDirs.set(repo, canonical(path.resolve(repo, git(repo, ['rev-parse', '--git-common-dir']))));
  return commonDirs.get(repo);
}

// Tree id of the working directory, built in a throwaway index so the user's staging area is untouched.
function treeOf(repo) {
  const tmp = path.join(os.tmpdir(), `review-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    const index = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'index']));
    if (fs.existsSync(index)) {
      fs.copyFileSync(index, tmp);
      const { atime, mtime } = fs.statSync(index); // keep git's "was this file changed in the same instant" check working
      fs.utimesSync(tmp, atime, mtime);
    }
    const env = { GIT_INDEX_FILE: tmp };
    git(repo, ['add', '-A'], env);
    return git(repo, ['write-tree'], env);
  } catch {
    failures.add(repo); // e.g. unresolved merge conflicts, or too slow
    return null;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function fingerprint(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_HASHED_BYTES) return `${stat.size}:${stat.mtimeMs}`;
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

// Adds `rel` (a file, or a folder to walk) under `base` to `out`. Nested repos and worktrees are checked on their own.
function addFiles(base, rel, out, label, wanted = () => true) {
  if (NOT_CHECKED.test(rel) || Object.keys(out).length > MAX_IGNORED_FILES) return;
  const full = path.join(base, rel);
  let stat;
  try { stat = fs.lstatSync(full); } catch { return; }
  if (stat.isDirectory()) {
    if (NOT_WALKED.has(path.basename(full)) || fs.existsSync(path.join(full, '.git'))) return;
    for (const name of fs.readdirSync(full)) addFiles(base, `${rel}/${name}`, out, label, wanted);
  } else if (stat.isFile() && !NOISE_FILE.test(rel) && wanted(rel)) {
    try { out[rel] = fingerprint(full); } catch { failures.add(`${label}/${rel}`); }
  }
}

function ignoredFiles(repo) {
  const out = {};
  try {
    for (const entry of git(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']).split('\0')) {
      // Other ignored folders are listed as one entry and never opened.
      const rel = entry.replace(/\/$/, '');
      if (AGENT_FILE.test(rel)) addFiles(repo, rel, out, path.basename(repo));
      else if (entry.endsWith('/') && path.basename(rel) === '.github') addFiles(repo, rel, out, path.basename(repo), (f) => AGENT_FILE.test(f));
    }
  } catch { failures.add(repo); }
  if (Object.keys(out).length > MAX_IGNORED_FILES) failures.add(`some ignored files in ${path.basename(repo)} (too many)`);
  return out;
}

// { trees: { repo: treeId }, files: { owner: { relativePath: fingerprint } } }
function snapshot(root) {
  const out = { trees: {}, files: {} };
  const repos = findRepos(root);
  for (const repo of repos) {
    const tree = treeOf(repo);
    if (!tree) continue;
    out.trees[repo] = tree;
    out.files[repo] = ignoredFiles(repo);
  }
  const top = canonical(root);
  if (!repos.includes(top)) {
    const setup = {};
    for (const rel of ['CLAUDE.md', 'AGENTS.md', '.claude']) addFiles(top, rel, setup, path.basename(top));
    out.files[top] = setup;
  }
  return out;
}

// What to compare a repo with when it wasn't there at the start. A new worktree of a known repo is compared
// with where its history left the starting commit, so commits made in it still count. Otherwise: its last commit.
function newRepoBase(repo, heads) {
  try {
    const start = heads[commonDir(repo)];
    if (start) return git(repo, ['rev-parse', `${git(repo, ['merge-base', 'HEAD', start])}^{tree}`]);
  } catch {}
  try { return git(repo, ['rev-parse', 'HEAD^{tree}']); } catch { return git(repo, ['hash-object', '-t', 'tree', '--stdin']); }
}

// The commit each repo or worktree started on.
function startingCommits(repos) {
  const starts = {};
  for (const repo of repos) {
    try { starts[repo] = git(repo, ['rev-parse', 'HEAD']); } catch {} // no commits yet
  }
  return starts;
}

function startingHeads(repos) {
  const heads = {};
  for (const repo of repos) {
    try {
      const key = commonDir(repo);
      heads[key] = heads[key] || git(repo, ['rev-parse', 'HEAD']);
    } catch {}
  }
  return heads;
}

const diffs = new Map();
function changedFiles(repo, a, b) {
  if (a === b) return [];
  const key = `${repo}|${a}|${b}`;
  if (!diffs.has(key)) diffs.set(key, git(repo, ['diff-tree', '-r', '--name-only', '--no-renames', a, b]).split('\n').filter(Boolean));
  return diffs.get(key);
}

const siblingsOf = (repo, known) => Object.keys(known).filter((other) => fs.existsSync(path.join(other, '.git')) && commonDir(other) === commonDir(repo));

// For each shared remote branch: the last of its commits that HEAD contains. It moves forward when that branch is
// pulled, merged or rebased onto, and stays put on a plain fetch or a local commit.
const SHARED_BRANCH = /^refs\/remotes\/[^/]+\/(HEAD|main|master|dev|develop)$/;
function upstreamPoints(repo) {
  const points = {};
  try {
    for (const ref of git(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes']).split('\n')) {
      if (!SHARED_BRANCH.test(ref)) continue;
      try { points[ref] = git(repo, ['merge-base', 'HEAD', ref]); } catch {} // unrelated history
    }
  } catch { failures.add(repo); }
  return points;
}
const allUpstreamPoints = (repos) => Object.fromEntries(repos.map((repo) => [repo, upstreamPoints(repo)]));

// Drops files that arrived from a shared remote branch since the start and are still exactly as received. Someone
// else's work is not for this session to review, but an edit or conflict resolution on top of it is.
function withoutReceived(repo, tree, files, start) {
  if (!files.length || !start) return files;
  const now = upstreamPoints(repo);
  for (const [ref, before] of Object.entries(start)) {
    if (!now[ref] || now[ref] === before) continue;
    try {
      const incoming = new Set(changedFiles(repo, before, now[ref]));
      const edited = new Set(changedFiles(repo, now[ref], tree));
      files = files.filter((f) => !incoming.has(f) || edited.has(f));
    } catch { failures.add(repo); }
  }
  return files;
}

// The same for other remote branches, such as a teammate's feature branch, but only for files that no commit of
// yours touched: otherwise pushing your own work would count as reviewing it. "Yours" means authored or committed
// with this repo's user.email. That avoids false alarms; it is not proof of who wrote the code.
function withoutOthersWork(repo, tree, files, start) {
  if (!files.length || !start) return files;
  let me;
  try { me = git(repo, ['config', 'user.email']).toLowerCase(); } catch { return files; } // can't tell who is who
  try {
    const incomingCommits = git(repo, ['log', '--format=%H %P', `${start}..HEAD`]).split('\n').filter(Boolean).map((l) => l.split(' '));
    if (!incomingCommits.length) return files;
    const local = new Set(git(repo, ['rev-list', `${start}..HEAD`, '--not', '--remotes']).split('\n'));
    const received = incomingCommits.filter(([id]) => !local.has(id));
    const parents = new Set(received.flatMap((c) => c.slice(1)));
    // The newest commit of each line of work that came from a remote.
    for (const [tip] of received.filter(([id]) => !parents.has(id))) {
      const before = git(repo, ['merge-base', start, tip]);
      const incoming = new Set(changedFiles(repo, before, tip));
      const edited = new Set(changedFiles(repo, tip, tree));
      const mine = new Set();
      // --diff-merges=c lists, for a merge, only the files its conflict resolution changed.
      let byMe = false;
      for (const line of git(repo, ['log', '--diff-merges=c', '--name-only', '--no-renames', '--format=%x01%ae%x01%ce', `${before}..${tip}`]).split('\n')) {
        if (line.startsWith('\x01')) byMe = line.slice(1).toLowerCase().split('\x01').includes(me);
        else if (line && byMe) mine.add(line);
      }
      files = files.filter((f) => !incoming.has(f) || edited.has(f) || mine.has(f));
    }
  } catch { failures.add(repo); }
  return files;
}

function treeChanges(from, to, state, approved) {
  const { heads, upstream = {}, starts = {} } = state;
  const files = [];
  for (const [repo, tree] of Object.entries(to)) {
    if (approved.includes(tree)) continue; // identical to approved content, e.g. reviewed work merged elsewhere
    let changed = changedFiles(repo, from[repo] || newRepoBase(repo, heads), tree);
    if (!from[repo] && changed.length) {
      // A new worktree can start from work approved earlier in the session: drop files that match what another
      // worktree of the same repo has in `from`, or any approved version.
      for (const known of [...siblingsOf(repo, from).map((s) => from[s]), ...approved]) {
        if (!changed.length) break;
        let differs;
        try { differs = new Set(changedFiles(repo, known, tree)); } catch { continue; } // a tree from another repo
        changed = changed.filter((f) => differs.has(f));
      }
    }
    changed = withoutReceived(repo, tree, changed.filter((f) => !NOT_CHECKED.test(f)), upstream[repo]);
    changed = withoutOthersWork(repo, tree, changed, starts[repo]);
    for (const f of changed) files.push(`${path.basename(repo)}/${f}`);
  }
  return files;
}

// Ignored and agent setup files. Only owners that still exist are compared, so removing a worktree is not a change.
function fileChanges(from, to) {
  const files = [];
  for (const [owner, now] of Object.entries(to)) {
    let before = from[owner];
    if (!before) {
      const others = fs.existsSync(path.join(owner, '.git')) ? siblingsOf(owner, from) : [];
      for (const [rel, hash] of Object.entries(now)) if (!others.some((s) => from[s][rel] === hash)) files.push(`${path.basename(owner)}/${rel}`);
      continue;
    }
    for (const rel of new Set([...Object.keys(before), ...Object.keys(now)])) {
      if (before[rel] !== now[rel]) files.push(`${path.basename(owner)}/${rel}`);
    }
  }
  return files;
}

const changes = (from, to, state, approved = []) => [...treeChanges(from.trees, to.trees, state, approved), ...fileChanges(from.files, to.files)];

// The part of a snapshot that belongs to one repo or to the workspace setup.
function only(snap, owner) {
  return { trees: owner in snap.trees ? { [owner]: snap.trees[owner] } : {}, files: owner in snap.files ? { [owner]: snap.files[owner] } : {} };
}
const owners = (snap) => [...new Set([...Object.keys(snap.trees), ...Object.keys(snap.files)])];
const same = (a, b, owner) => JSON.stringify(only(a, owner)) === JSON.stringify(only(b, owner));
function copy(to, from, owner) {
  for (const key of ['trees', 'files']) if (owner in from[key]) to[key][owner] = from[key][owner];
}

// The last line that starts with "Verdict:" decides. Anything but a plain "Ready" does not approve.
const verdictLines = (message) => String(message || '').split('\n').map((l) => l.replace(/[*_#>`]/g, '').trim()).filter((l) => /^verdict\s*:/i.test(l));
function isReady(message) {
  const lines = verdictLines(message);
  return lines.length > 0 && /^verdict\s*:\s*ready\s*($|[.!])/i.test(lines[lines.length - 1]);
}

// In auto mode a subagent delivers its report by calling SubagentHandback, and SubagentStop then has no final
// message. The report is read from the agent's transcript: the last delivery that wasn't refused and answers the
// latest request.
function handedBack(transcript) {
  let report = '';
  let id = null;
  let lines = [];
  try { lines = fs.readFileSync(transcript, 'utf8').split('\n'); } catch { return ''; }
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta || !entry.message) continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [{ type: 'text' }];
    if (entry.type === 'user' && !content.some((c) => c.type === 'tool_result')) { report = ''; id = null; }
    for (const c of content) {
      if (c.type === 'tool_use' && c.name === 'SubagentHandback') { id = c.id; report = String((c.input || {}).message || ''); }
      if (c.type === 'tool_result' && c.tool_use_id === id && c.is_error) report = '';
    }
  }
  return report;
}

function reportOf(input) {
  const message = input.last_assistant_message;
  return verdictLines(message).length ? message : handedBack(input.agent_transcript_path) || message || '';
}

const failureText = () => `Review check: could not check ${[...failures].map((f) => path.basename(f)).join(', ')}, so changes there may be unreviewed.`;
const warn = (text) => console.log(JSON.stringify({ systemMessage: text }));
const isRunning = (t) => !['completed', 'failed', 'killed'].includes(t.status);

function main(input) {
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const id = crypto.createHash('sha1').update(`${input.session_id}|${path.resolve(root)}`).digest('hex').slice(0, 16);
  const file = path.join(os.tmpdir(), `claude-review-state-v3-${id}.json`);
  let state = null;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const save = () => fs.writeFileSync(file, JSON.stringify(state));
  const event = input.hook_event_name;

  if (!state) {
    const now = snapshot(root);
    const repos = Object.keys(now.trees);
    state = { baseline: now, reviewed: structuredClone(now), heads: startingHeads(repos), starts: startingCommits(repos), upstream: allUpstreamPoints(repos), approved: [], running: {}, blocked: [], blocks: 0 };
    save();
    if (event === 'Stop') { if (failures.size) warn(failureText()); return; } // nothing to compare with
  }

  if (event === 'UserPromptSubmit' && state.idle) {
    // Nothing of Claude's was running since its last turn ended, so these edits are someone else's.
    const now = snapshot(root);
    for (const owner of owners(state.idle)) {
      if (!owners(now).includes(owner) || same(state.idle, now, owner)) continue;
      copy(state.baseline, now, owner);
      copy(state.reviewed, now, owner);
    }
    delete state.idle; // used once: after an interrupted turn there is no Stop, so nothing gets accepted
    save();
  } else if (event === 'SubagentStart' && reviewers.includes(input.agent_type)) {
    state.running[input.agent_id] = snapshot(root);
    delete state.idle;
    save();
  } else if (event === 'SubagentStop' && reviewers.includes(input.agent_type) && state.running[input.agent_id]) {
    // Only what the reviewer saw at its start counts, so edits made during or after the review do not.
    const seen = state.running[input.agent_id];
    delete state.running[input.agent_id];
    const report = reportOf(input);
    if (!report) {
      // No report at all is not a rejection, but say so: silently ignoring it looks like the review never counted.
      save();
      warn('Review check: could not read the reviewer\'s report, so this review does not count as an approval.');
      return;
    }
    state.rejected = !isReady(report);
    if (state.rejected) {
      // Also withdraws any earlier approval of the same content.
      state.approved = state.approved.filter((t) => !Object.values(seen.trees).includes(t));
      for (const owner of owners(seen)) {
        if (!same(state.reviewed, seen, owner) || same(state.baseline, seen, owner)) continue;
        for (const key of ['trees', 'files']) {
          if (owner in state.baseline[key]) state.reviewed[key][owner] = state.baseline[key][owner];
          else delete state.reviewed[key][owner];
        }
      }
    } else {
      // Remember the content of repos that changed, so the same content is accepted elsewhere too.
      for (const [repo, tree] of Object.entries(seen.trees)) if (state.reviewed.trees[repo] !== tree) state.approved.push(tree);
      state.approved = state.approved.slice(-20);
      for (const owner of owners(seen)) copy(state.reviewed, seen, owner);
      state.blocked = [];
      state.blocks = 0;
    }
    save();
  } else if (event === 'Stop') {
    delete state.idle;
    save();
    const running = (input.background_tasks || []).filter(isRunning);
    // A reviewer still working in the background will wake Claude when it finishes.
    if (running.some((t) => reviewers.includes(t.agent_type))) return;
    const now = snapshot(root);
    const isClean = (snap) => !changes(state.reviewed, snap, state, state.approved).length // approved
      || !changes(state.baseline, snap, state).length; // or back to how it started
    // Remember what was clean when Claude went idle.
    const goIdle = () => {
      if (running.length) return;
      state.idle = { trees: {}, files: {} };
      for (const owner of owners(now)) if (isClean(only(now, owner))) copy(state.idle, now, owner);
      save();
    };
    if (isClean(now)) { goIdle(); if (failures.size) warn(failureText()); return; }
    const unreviewed = changes(state.reviewed, now, state, state.approved);
    const key = crypto.createHash('sha1').update(JSON.stringify(now)).digest('hex');
    const list = unreviewed.slice(0, 8).join(', ') + (unreviewed.length > 8 ? `, and ${unreviewed.length - 8} more` : '');
    if (state.blocked.includes(key) || state.blocks >= MAX_BLOCKS) {
      goIdle();
      warn(`Review check: finishing with changes no review has approved (${list}).${failures.size ? ` ${failureText()}` : ''}`);
      return;
    }
    state.blocked.push(key);
    state.blocks++;
    save();
    const why = state.rejected ? 'The last review did not end with "Verdict: Ready"' : 'Files changed without an approved review';
    console.log(JSON.stringify({
      decision: 'block',
      reason: `${why}: ${list}. Before finishing, run the \`${reviewers[0]}\` agent in the foreground (a new one, not an agent that wrote the change). Give it the original request, the user's answers, where the change is and the files listed here (some may be git-ignored, so a diff will not show them). It must end with a "Verdict: Ready", "Verdict: Needs changes" or "Verdict: Not verified" line. Fix blocking findings and have it reviewed again. If it could not run the tests, if you need the user's decision, if a review is impossible or if the user told you to skip it, say clearly in your reply that no review approved this change and why.`,
      ...(failures.size ? { systemMessage: failureText() } : {}),
    }));
  }
}

let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let input = {};
  try {
    input = JSON.parse(raw || '{}');
    main(input);
  } catch (e) {
    console.error(`require-review: ${e.message}`);
    if (input.hook_event_name === 'Stop') warn(`Review check failed (${e.message}); changes may be unreviewed.`);
  }
});
