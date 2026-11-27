# Claude Code setup — instructions for Claude

You are installing the user's portable Claude Code setup. Follow these steps in order. Be additive:
**merge** into existing files, never overwrite or delete the user's existing config. Show the user what
you will change before changing `~/.claude/settings.json`.

Terms: `<repo>` = the root of this repo (the directory that contains `shared/`, `claude/`, `copilot/`).
`~/.claude` = `%USERPROFILE%\.claude` on Windows, `$HOME/.claude` elsewhere. `<ws>` = the workspace
root chosen in step 2. All paths below are relative to `<repo>` unless they start with `<ws>` or `~`.

**Operating-system rule:** the hook scripts here are Node.js and run on Windows, macOS and Linux. If
you ever need a hook or command that is shell-specific, write it for this machine's OS and shell
(check step 1) rather than copying a Windows/PowerShell snippet verbatim, and tell the user what you
adapted.

## 1. Inspect the machine
- OS and shell; availability of `node` (18+), `npm`, `git`, `gh`, and `winget`/`brew`/`apt`.
  If Node is missing, stop and ask the user to install it (the scripts need it).
- What exists: `~/.claude/settings.json`, `~/.claude/CLAUDE.md`, `~/.claude/plugins/installed_plugins.json`.
- `node scripts/selftest.js` — checks that this repo's scripts, generated files and file references work
  on this machine. If any check fails, stop and tell the user before installing anything.
- `node scripts/manifest.js list` — what a previous run already installed (skip those unless the user
  wants a reinstall).
- Whether `qmd` and `rtk` are already on PATH.

## 2. Let the user choose
Read `claude/plugins/catalog.json`. Use AskUserQuestion (multiSelect; split across several questions if
needed) for: plugins/tools (`items`), optional hooks, agents, skills, and extras. Mark what's already
installed. Then ask for the **workspace root** (default suggestion: the parent folder of the user's
repos). Install nothing that wasn't selected.

## 3. Merging settings (applies to every step below)
Never hand-edit JSON for hooks/settings. Use the merge script:
```
node scripts/merge-settings.js --target <settings.json> --source <snippet.json> [--var NAME=value] --dry-run
```
Run with `--dry-run` first, show the user the added/skipped/conflicts report, then run it for real. It
backs up the target, dedupes hooks, drops `_note` keys, and keeps existing scalar values (conflicts are
reported; use `--overwrite` only if the user agrees). Global settings: `~/.claude/settings.json`.
Workspace settings: `<ws>/.claude/settings.json`. Personal workspace settings:
`<ws>/.claude/settings.local.json`.

## 4. Extras (if selected)
- **global-base:** `claude/global/CLAUDE.md` → `~/.claude/CLAUDE.md` (copy if missing, otherwise append
  missing lines). `claude/global/settings.base.json` → merge into `~/.claude/settings.json`.
- **permissions:** merge `claude/templates/permissions.local.json` into `<ws>/.claude/settings.local.json`.
- **seed-memories:** memory lives at `~/.claude/projects/<workspace-path-slug>/memory/` (the slug is the
  absolute workspace path with separators and `:` replaced by `-`; copy the form of an existing entry in
  `~/.claude/projects/`). Copy `claude/templates/memory/*` there, merging `MEMORY.md` lines without
  duplicates.

## 5. Plugins/tools (each selected `items` entry)
Follow `claude/plugins/<id>/README.md` exactly: install, configure, then run its Verify step and report
the result. Ask the user for anything user-specific (e.g. QMD collection names and folders); never guess.

## 6. Hooks (each selected `optionalHooks` entry, plus any listed under a plugin)
All optional hooks are workspace-scoped. For each: create `<ws>/.claude/scripts/`, copy the
entry's `scripts` files there, then merge the entry's `file` into `<ws>/.claude/settings.json`
(step 3). For `qmd-tracking` also create `<ws>/.claude/qmd-map.json` (see `claude/plugins/qmd/README.md`).
`require-review` needs the `reviewer` agent (step 7); if the user didn't select it, ask to add it or skip the
hook. Tell the user what it does: Claude is sent back for a review whenever it would end a turn with code
changes that no review ended with `Verdict: Ready`. It checks git repos in `<ws>` (up to 4 folders deep) and
their linked worktrees, including markdown, plus `<ws>/CLAUDE.md` and `<ws>/.claude/`. Of the files git ignores,
it checks only agent files (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.codex/`, `.agents/`, and Copilot instructions,
agents, prompts, hooks and skills under `.github/`; only fingerprints are stored). Everything else ignored, such as
dependencies, build output and `.env`, is not checked. It also skips plan and backlog folders and
`settings.local.json`. Code pulled or merged from the remote's main, master, dev or develop branch isn't counted
while it stays unchanged (code pushed straight to those branches is therefore not asked for again). From other
remote branches, it skips unchanged files that only other people committed (told apart by each repo's
`user.email`, so your own work, including from another computer, is still checked).
Checks that write files git doesn't ignore (test reports, for example) make the hook ask for another review, so
offer to add those paths to the repo's `.git/info/exclude`.
The reviewer must be able to run the checks, otherwise it answers `Verdict: Not verified`. So offer to allow them
(see "Test commands" below).
Edits made while Claude is idle are accepted; edits by the user or another session during Claude's work are not told apart, so
use one worktree per parallel session. It does not judge review quality, and it gives up with a visible
warning instead of looping.

**Test commands** (for `require-review`):
- Find each repo's required checks in its agent instruction files (`CLAUDE.md`, `AGENTS.md`, including ones in
  subfolders) and CI workflows first, then `package.json`, `Makefile`, `pyproject.toml` and the README. Manifests
  alone miss commands.
- Cover every part of every repo (each package, service or backend): tests, type check and lint. Say which parts
  have no working command.
- Propose only commands that don't edit files. Check what each one actually runs: leave out `--fix`, formatters in
  write mode and hook runners such as `pre-commit run` that can rewrite files; look for a check-only form.
- Use forms that work on this OS from `<ws>` (such as `npm --prefix <repo> test`), without watch mode. Don't
  trust a script just because it is listed: its target may be missing or written for another OS.
- Show each command, what it runs and the exact permission rule. An allowed command runs project code without
  asking, so merge into `<ws>/.claude/settings.local.json` only what the user approves. Rules match the command
  text, so if RTK or another hook rewrites commands, confirm on the first review that they run as intended.

## 7. Workspace (if `workspace-skeleton`, agents or skills were selected)
- Copy `claude/templates/workspace/CLAUDE.md` to `<ws>/CLAUDE.md` (append missing sections if one exists).
- **Workspace README** (`workspace-readme` extra): see step 8b. Do not put it inside `.claude/`.
- Copy `claude/templates/workspace/.claude/plans/backlog.md` to `<ws>/.claude/plans/backlog.md` (skip if
  it exists).
- Copy chosen agents from `claude/templates/agents/` to `<ws>/.claude/agents/`. If QMD is installed, add
  `mcp__plugin_qmd_qmd__query`, `mcp__plugin_qmd_qmd__get`, `mcp__plugin_qmd_qmd__multi_get` to the
  `tools:` line of planner and researcher, and ask which collections they should search.
- Copy chosen skill folders from `claude/templates/skills/` to `<ws>/.claude/skills/` (don't overwrite
  an existing skill of the same name).
- **`.claude/` lives only at the workspace root.** Never put hooks, settings, agents or skills inside
  an individual repo.
- These files are generated from `shared/`. If the user wants to change an agent or the instructions,
  change the source in `shared/` and run `node scripts/build.js`.

## 8. Repos inside the workspace
- **Optional: init each repo.** List the git repos directly under `<ws>` and ask (multiSelect) which
  should get a repo-level `CLAUDE.md`. For each selected repo that lacks one, run the `init` skill with
  that repo as the working directory. Skip repos that already have one.
- **Always, right after init (and for every repo that already has a `CLAUDE.md`):** append `CLAUDE.md`
  to that repo's `.git/info/exclude` (create the file if missing, skip lines already present), and also
  `.claude/` and `**/.claude/.qmd-dirty-*` if QMD tracking was installed. Don't edit tracked
  `.gitignore` files. If `CLAUDE.md` is already tracked by git, skip that repo and tell the user.
- Folders in `<ws>` that aren't git repos need nothing.

## 8b. Workspace README (if `workspace-readme` was selected)
`<ws>/README.md` is for the developer, not the agent, so it lives at the workspace root (never inside
`.claude/` or any repo).
- Copy `shared/templates/workspace-readme.md` to `<ws>/README.md`. If one exists, only append the
  missing sections; never rewrite the user's text.
- Fill the table between the `repos:start`/`repos:end` markers: one row per git repo directly under `<ws>`.
  Read each repo's `package.json`, `pyproject.toml`, `Makefile` or README for install/run/test commands.
  Leave a cell empty rather than guessing, show the result to the user, and ask about gaps.
- If `<ws>` is itself a git repo, add `README.md` to its `.git/info/exclude` (it holds personal notes).

## 9. Record and verify
- For every installed item (this also lets `UPDATE.md` find what to update later): `node scripts/manifest.js add <id> --kind <plugin|hook|agent|skill|extra> --workspace <ws>`.
- Verification checklist; report each as pass/fail:
  - `~/.claude/settings.json` and `<ws>/.claude/settings.json` parse as valid JSON.
  - Each installed CLI answers (`qmd --version`, `rtk --version`/`rtk gain`).
  - `<ws>/.claude/` contains the expected agents/skills/scripts; no `.claude/` inside any repo.
  - Each repo's `CLAUDE.md` is untracked and listed in its `.git/info/exclude` (`git status` is clean of it).
  - `<ws>/README.md` exists at the workspace root (not in `.claude/` or any repo) if selected.
  - Hook scripts run: pipe `{}` into `node <ws>/.claude/scripts/<script>.js ...`; it must exit 0.
- Summarize what was installed, skipped, and any manual follow-ups. Tell the user to restart Claude Code
  (or run `/reload-plugins`) so plugins and hooks load.
- Do not commit or push anything unless asked.
