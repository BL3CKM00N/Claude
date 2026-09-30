---
name: github
description: Read and browse the user's GitHub repositories (private and public) via the GitHub REST API: list repos, read files and READMEs, browse trees, search code, view commits, diffs, branches, issues, pull requests, Actions runs and releases, and clone repos. Use whenever the user mentions GitHub, "my repos", a repo by name, asks what's in one of their repositories, wants to look at code/commits/issues/PRs on GitHub, or wants to clone one of their projects. Works without the gh CLI.
---

# GitHub skill

Gives Claude access to the user's GitHub account through a personal access token. The `gh` CLI is **not** installed on this machine; use this helper instead.

## Configuration

Token lives in `~/.claude/credentials/github` (chmod 600) as `GITHUB_TOKEN=...`. The helper reads it automatically; a `GITHUB_TOKEN` env var overrides it. Never print, cat or echo that file or the token.

## The helper script

```bash
node ~/.claude/skills/github/scripts/github.mjs <command> [args]
```

Run with no args for the full command list. `<repo>` is either `name` (resolved to the user's own account) or `owner/name`.

```bash
# ---- Read (no confirmation needed) ----
github.mjs whoami                       # login, token expiry, rate limit
github.mjs repos [--all] [--owner X]    # recently pushed repos (tab-separated)
github.mjs repo <repo>                  # full repo JSON
github.mjs tree <repo> [--path src]     # recursive file listing
github.mjs file <repo> <path> [--ref R] # file contents
github.mjs readme <repo>
github.mjs search-code "<query>" [--repo R]
github.mjs branches | releases | runs <repo>
github.mjs commits <repo> [--ref R] [--path P] [--limit N]
github.mjs commit <repo> <sha>
github.mjs diff <repo> main...feature
github.mjs issues|prs <repo> [--state all]
github.mjs issue <repo> <n> | pr <repo> <n> [--diff]
github.mjs clone <repo> [dir]           # token passed as a one-off header, not saved in .git/config
github.mjs api GET <path>               # raw escape hatch for any REST endpoint

# ---- Mutate (ask the user first, then add --yes) ----
github.mjs issue-create <repo> "<title>" --body "..." --yes
github.mjs comment <repo> <n> "<body>" --yes
github.mjs api POST|PATCH|PUT|DELETE <path> '<json>' --yes
```

Without `--yes`, mutating commands only print what they would do (exit code 3).

## Rules

- Reading anything is fine without asking.
- Anything that changes GitHub state (issues, comments, PRs, pushes, settings, deleting) needs an explicit "go" from the user for that specific action.
- For deeper work on a repo (editing code, running it), prefer cloning it locally, or check whether it already exists under `~/Desktop/Projects/` first.
- If a call returns 401, the token has probably expired or been revoked: tell the user to create a new one and update `~/.claude/credentials/github`. A 404 on a repo that should exist usually means the fine-grained token doesn't include that repo.
