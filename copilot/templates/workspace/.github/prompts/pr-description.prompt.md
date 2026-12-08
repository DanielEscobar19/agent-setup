---
description: "Draft a pull request title and description for the current branch from its commits and diff, using the repo's PR template. Only asks for what git can't tell (ticket link, media). Trigger with /pr-description."
mode: agent
---
<!-- GENERATED from shared/skills/pr-description/SKILL.md by scripts/build.js — edit the source, not this file. -->

# PR description generator

## 1. Find the template
Use the first that applies, in this priority order:
1. **The repo's own template**: `.azuredevops/pull_request_template.md`, `.github/pull_request_template.md`, `docs/pull_request_template.md` (also check `.github/PULL_REQUEST_TEMPLATE/` for multiple templates).
2. **A template inferred from completed PRs**: if the repo has none, look at the last few merged/completed PRs (`gh pr list --state merged --limit 5`, then `gh pr view <n> --json body`; on Azure DevOps use `az repos pr list --status completed --top 5`). If most share a recurring structure (same headings/sections/checklists), reuse that structure. Skip it if the bodies are empty or have no common shape, or if the CLI isn't available or authenticated.
3. **A template the user proposes**: if 1 and 2 gave nothing, ask once whether they have a template or structure in mind (pasted text or a file path).
4. **The bundled default template**: `pr-description.template.md` (relative to this file), used when the user has none.
Read the chosen template first and keep its structure and wording; only replace placeholders. Tell the user in one line which source you used.

## 2. Gather git context yourself
- `git branch --show-current`; find the base branch (`git remote show origin`, usually `develop` or `main`).
- `git log <base>..HEAD --oneline` (exclude merge commits and commits unrelated to this branch) and `git diff <base>...HEAD --stat`.
- Read actual diffs when a commit subject alone isn't enough to describe the change accurately.

## 3. Ask only what git can't tell you, in one message
- Ticket URL(s) (accept "N/A" and don't ask again in the same conversation).
- Whether media (screenshot/gif/video) will be attached.
- Related PR in another repo, only if the change plainly has a counterpart.
Infer everything else (change description, deployment notes, DB/API changes) from the diff.

## 4. Output rules
- PR title: natural English with spaces, never camelCase/PascalCase. Follow the template's title format.
- Markdown links must never be wrapped in backticks (they stop being clickable).
- Show the drafted title and full description in chat and wait for explicit confirmation.
  Never create or update the PR before that confirmation.
