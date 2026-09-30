---
name: uptimekuma
description: Check the user's Uptime Kuma monitoring at uptime.home.flashba.ng: which monitors are up or down, response times, TLS certificate expiry, and public status pages. Read-only via the API key on the Prometheus /metrics endpoint. Use whenever the user mentions Uptime Kuma, uptime monitoring, "is X up", monitor status, downtime, or certificate expiry of their monitored sites.
---

# Uptime Kuma skill

Read-only view of the user's Uptime Kuma instance.

## Access

- Base URL: `http://uptime.home.flashba.ng` (LAN only, DNS A record to the Dokploy host 192.168.1.115, Traefik route on port 3001, **http only**: https has no route and returns a 404 / TLS failure).
- Runs as the `UptimeKuma` compose project in Dokploy (uptime-kuma + MariaDB).
- Credentials: `~/.claude/credentials/uptimekuma` (`UPTIMEKUMA_BASE_URL`, `UPTIMEKUMA_API_KEY`). Env vars override. Never print or cat that file.
- **An Uptime Kuma API key (`uk1_...`) only unlocks `/metrics`** (basic auth, empty user, key as password). Uptime Kuma has no REST API otherwise (the UI talks socket.io), so this skill cannot add, edit, pause or delete monitors. Point the user to the web UI for that.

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

## Monitors (checked 2026-09-29)

6 HTTP monitors, all UP: Mail (d44n.email), CDN, HomeAssistant, Van Uden Electronics, Bitwarden, Zeldenroos Dev. Monitor id 5 no longer exists. Only http monitors expose TLS cert days; push/ping/port monitors would show status and response time only.

## Notes

- Uptime Kuma sits on the same LAN host as most of the monitored services' proxy, so if it reports many things DOWN at once, suspect Uptime Kuma / the network / Dokploy before the individual sites.
- No write commands exist, so no `--yes` flow is needed.
