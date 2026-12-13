# Services

Each service has a skill in `~/.claude/skills/<skill>/`. Run its script with no args for the command list; the SKILL.md has the details.

| Service | Skill | Script | Host | Creds file |
|---|---|---|---|---|
| Cloudflare DNS | `cloudflare` | `python3 ~/.claude/skills/cloudflare/scripts/cloudflare.py` | Cloudflare API | `cloudflare` |
| Dokploy | `dokploy` | `node ~/.claude/skills/dokploy/scripts/dokploy.mjs` | `http://deployment.home.flashba.ng:3000` | `dokploy` |
| GitHub | `github` | `node ~/.claude/skills/github/scripts/github.mjs` | account `BL3CKM00N` | `github` |
| OPNsense | `opnsense` | `node ~/.claude/skills/opnsense/scripts/opnsense.mjs` | `http://router.home.flashba.ng` (192.168.1.1) | `opnsense` |
| TrueNAS | `truenas` | `node ~/.claude/skills/truenas/scripts/truenas.mjs` | `https://storage.home.flashba.ng` | `truenas` |
| Proxmox VE | `proxmox` | `node ~/.claude/skills/proxmox/scripts/proxmox.mjs` | `https://server.home.flashba.ng:8006` | `proxmox` |
| Mailcow | `mailcow` | `node ~/.claude/skills/mailcow/scripts/mailcow.mjs` | `https://d44n.email` (API only via `ssh mail`) | `mailcow` |
| TransIP | `transip` | `node ~/.claude/skills/transip/scripts/transip.mjs` | `https://api.transip.nl/v6` (IP-whitelisted) | `transip` + `transip.key` |
| Epik | `epik` | `node ~/.claude/skills/epik/scripts/epik.mjs` | `https://usersapiv2.epik.com/v2` (IP-whitelisted) | `epik` |
| Uptime Kuma | `uptimekuma` | `node ~/.claude/skills/uptimekuma/scripts/uptimekuma.mjs` | `http://uptime.home.flashba.ng` (read-only, /metrics key) | `uptimekuma` |

- For anything touching these services, use the skill. There is no `gh` CLI; use the `github` skill.
- Reads and diagnostics run freely. Anything that changes state needs an explicit "go" from the user before passing `--yes`. Approval is per action.
- Dokploy: when deploying a new app, create DB + app, wire env vars, and offer to enable backups, all through Dokploy.

# Credentials

- All credentials live in `~/.claude/credentials/<service>` as `KEY=VALUE` lines. Folder `chmod 700`, files `chmod 600`.
- Never put credentials in skill folders, project repos, or anywhere else. Scripts read them from this folder.
- Never print or echo credential values.

# SSH targets

- Defined in `~/.ssh/config` (all on port 22). Connect with `ssh <alias>`:
  - `server`: root@server.home.flashba.ng
  - `deployment`: deployment@deployment.home.flashba.ng (the Dokploy host)
  - `mail`: root@d44n.email
  - `proxy`: root@94.75.223.130
- Check `~/.ssh/config` again if an alias seems missing, since this list can go stale.

# Writing style

- Never use em dashes (—) in anything: replies, files, code comments, commit messages, docs. Use commas, colons, parentheses, periods, or a plain hyphen instead. The `emdash-guard` Stop hook enforces this on replies.

# Git identity

- Always commit as `Uden,Daan D.P.M. van <34892974+BL3CKM00N@users.noreply.github.com>`, no matter what a repo's local config says. Never pass `--author` or `-c user.*` with a different identity. Also enforced via `GIT_AUTHOR_*` / `GIT_COMMITTER_*` in `settings.json`.
- Never mention Claude in commits or pull requests: no `Co-Authored-By` trailer, no "Generated with Claude Code" line, no other attribution. (Referring to a file such as `CLAUDE.md` by name is fine.) The one exception is my config repo `BL3CKM00N/Claude` (`~/.claude`): you may mention yourself there, and its commits end with `Co-Authored-By: Claude <noreply@anthropic.com>`. You are still not the author or committer.

# Config layout

- My own config in `~/.claude` is `CLAUDE.md`, `README.md` (index), `settings.json`, `skills/`, `hooks/`, `credentials/`. Everything else there is Claude runtime state.
- `~/.claude` is a git repo (`origin` = `BL3CKM00N/Claude`, branch `main`). Whenever you change my config (CLAUDE.md, README.md, settings.json, skills, hooks), always commit and push it to `main` right away, without asking.
