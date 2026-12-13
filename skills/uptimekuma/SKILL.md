---
name: uptimekuma
description: Check the user's Uptime Kuma monitoring at uptime.home.flashba.ng: which monitors are up or down, response times, TLS certificate expiry, and public status pages. Reads via the API key on /metrics; adds, edits, pauses and deletes monitors via a socket.io login (scripts/manage.mjs). Use whenever the user mentions Uptime Kuma, uptime monitoring, "is X up", monitor status, downtime, or certificate expiry of their monitored sites.
---

# Uptime Kuma skill

Two helpers: `uptimekuma.mjs` (read-only status) and `manage.mjs` (create/change monitors).

## Access

- Base URL: `http://uptime.home.flashba.ng` (LAN only, DNS A record to the Dokploy host 192.168.1.115, Traefik route on port 3001, **http only**: https has no route and returns a 404 / TLS failure).
- Runs as the `UptimeKuma` compose project in Dokploy (uptime-kuma + MariaDB).
- Credentials: `~/.claude/credentials/uptimekuma` (`UPTIMEKUMA_BASE_URL`, `UPTIMEKUMA_API_KEY`). Env vars override. Never print or cat that file.
- The API key (`uk1_...`) only unlocks `/metrics` (basic auth, empty user, key as password). Changes go through socket.io with `UPTIMEKUMA_USERNAME` / `UPTIMEKUMA_PASSWORD` from the same creds file (used by `manage.mjs`). Never print them.

## Helper script

`node ~/.claude/skills/uptimekuma/scripts/uptimekuma.mjs <command>` (no args prints the list).

```bash
S=~/.claude/skills/uptimekuma/scripts/uptimekuma.mjs
node $S overview               # START HERE: counts, anything not UP, certs <14d
node $S monitors [filter]      # status, response ms, cert days, target
node $S down | certs
node $S monitor <name|id>      # one monitor as JSON
node $S metrics [filter]       # raw Prometheus text
node $S status-page <slug>     # public status page JSON (no key needed)
```

Status values come from `monitor_status`: UP, DOWN, PENDING, MAINTENANCE.

## Monitors (checked 2026-10-12)

18 monitors, all UP (web sites, VPS ping, Proxmox/TrueNAS/OPNsense/Dokploy, Mail SMTP/IMAPS ports). Monitor id 5 no longer exists. Only http monitors expose TLS cert days; ping/port monitors show status and response time only.

## Making / changing monitors

Use `manage.mjs`, NOT the browser UI. Run it with no args for the command list. Changes need the user's explicit "go", then `--yes` (dry run without it).

```bash
M=~/.claude/skills/uptimekuma/scripts/manage.mjs
node $M list                                   # ids, types, names
node $M add http  "Name" https://example.com --tag Public --yes      # web site (60s interval, 2 retries)
node $M add http  "Name" https://192.168.1.x:8006 --ignore-tls --tag Infra --yes   # self-signed cert
node $M add ping  "Name" 94.75.223.130 --tag Infra --yes
node $M add port  "Name" d44n.email --port 25 --tag Mail --yes
node $M pause|resume|delete <id> --yes
node $M seturl <id> <url> --yes
node $M notifications / notify-all <notifId> --yes
```

- Names must be unique (an existing name is refused). Tags: `Public` (sites), `Infra` (home/VPS), `Mail`.
- After adding a monitor for a new Dokploy site, check it appears with `uptimekuma.mjs monitors <name>`.
- A newly deployed site on a real domain should get an `http` monitor with that https URL and tag `Public`.

## Notes

- Uptime Kuma sits on the same LAN host as most of the monitored services' proxy, so if it reports many things DOWN at once, suspect Uptime Kuma / the network / Dokploy before the individual sites.
