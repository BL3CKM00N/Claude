# ~/.claude

My Claude Code setup, maintained together with Claude (Anthropic's AI assistant), which is credited as co-author on commits in this repo. The files below are mine; everything else in this folder (sessions, projects, cache, history, backups, ...) is Claude's own runtime state, leave it alone.

```
README.md        this index
CLAUDE.md        global instructions, loaded every session
settings.json    hooks, permissions, git identity env
skills/          one folder per service: SKILL.md + scripts/<skill>.<ext>
hooks/           <what>-guard.py scripts wired up in settings.json
credentials/     one KEY=VALUE file per service (never commit or print)
```

## Skills

| Skill | Service | Script | Creds (`~/.claude/credentials/…`) |
|---|---|---|---|
| `cloudflare` | Cloudflare DNS records | `scripts/cloudflare.py` | `cloudflare`: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| `dokploy` | Dokploy deploys + backups | `scripts/dokploy.mjs` | `dokploy`: `DOKPLOY_BASE_URL`, `DOKPLOY_API_KEY` |
| `github` | GitHub repos, PRs, issues | `scripts/github.mjs` | `github`: `GITHUB_TOKEN` |
| `opnsense` | Router / firewall | `scripts/opnsense.mjs` | `opnsense`: `OPNSENSE_BASE_URL`, `OPNSENSE_API_KEY`, `OPNSENSE_API_SECRET` |
| `truenas` | NAS / ZFS storage | `scripts/truenas.mjs` | `truenas`: `TRUENAS_BASE_URL`, `TRUENAS_API_KEY` |
| `proxmox` | Proxmox VE host + VMs | `scripts/proxmox.mjs` | `proxmox`: `PROXMOX_BASE_URL`, `PROXMOX_TOKEN_ID`, `PROXMOX_TOKEN_SECRET` |
| `mailcow` | Mail server (domains, mailboxes, aliases) | `scripts/mailcow.mjs` | `mailcow`: `MAILCOW_URL`, `MAILCOW_API_KEY` |
| `transip` | Registrar (domains, nameservers, DNSSEC) | `scripts/transip.mjs` | `transip`: `TRANSIP_LOGIN`, `TRANSIP_KEY_FILE` (+ `transip.key`) |
| `epik` | Registrar (flashba.ng) | `scripts/epik.mjs` | `epik`: `EPIK_SIGNATURE` |
| `uptimekuma` | Uptime monitoring (read-only) | `scripts/uptimekuma.mjs` | `uptimekuma`: `UPTIMEKUMA_BASE_URL`, `UPTIMEKUMA_API_KEY` |
| `registrars` | Umbrella over `transip` + `epik` (merged domain overview) | `scripts/registrars.mjs` | none (uses the skills' creds) |

Run any script without args for its command list. Writes require `--yes`.

## Hooks

| Hook | Event | Does |
|---|---|---|
| `emdash-guard.py` | Stop | Rejects replies containing an em dash |
| `bash-guard.py` | PreToolUse (Bash) | Blocks or asks on destructive shell commands |

## Conventions

- Skill folder name = script name = service name, short and lowercase.
- Credentials live only in `credentials/<service>` (`KEY=VALUE`, chmod 600).
