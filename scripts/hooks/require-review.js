#!/usr/bin/env node
// Claude Code hook: when files changed and no reviewer has approved that exact content, send Claude back to get
// a review before it ends its turn. One script handles every event, chosen by hook_event_name:
//   SessionStart / UserPromptSubmit  remember the starting content; accept edits made while Claude was idle
//   SubagentStart / SubagentStop     remember what a reviewer saw; approve it only on "Verdict: Ready"
//   Stop                             block if the content differs from what was approved
// Optional argv: names of the agents that count as reviewers (default: reviewer).
//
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

function treeChanges(from, to, heads, approved) {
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
    for (const f of changed) if (!NOT_CHECKED.test(f)) files.push(`${path.basename(repo)}/${f}`);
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

const changes = (from, to, heads, approved = []) => [...treeChanges(from.trees, to.trees, heads, approved), ...fileChanges(from.files, to.files)];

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
function isReady(message) {
  const lines = String(message || '').split('\n').map((l) => l.replace(/[*_#>`]/g, '').trim()).filter((l) => /^verdict\s*:/i.test(l));
  return lines.length > 0 && /^verdict\s*:\s*ready\s*($|[.!])/i.test(lines[lines.length - 1]);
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
    state = { baseline: now, reviewed: structuredClone(now), heads: startingHeads(Object.keys(now.trees)), approved: [], running: {}, blocked: [], blocks: 0 };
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
    state.rejected = !isReady(input.last_assistant_message);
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
    const isClean = (snap) => !changes(state.reviewed, snap, state.heads, state.approved).length // approved
      || !changes(state.baseline, snap, state.heads).length; // or back to how it started
    // Remember what was clean when Claude went idle.
    const goIdle = () => {
      if (running.length) return;
      state.idle = { trees: {}, files: {} };
      for (const owner of owners(now)) if (isClean(only(now, owner))) copy(state.idle, now, owner);
      save();
    };
    if (isClean(now)) { goIdle(); if (failures.size) warn(failureText()); return; }
    const unreviewed = changes(state.reviewed, now, state.heads, state.approved);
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
