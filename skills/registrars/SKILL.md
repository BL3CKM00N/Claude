---
name: registrars
description: Umbrella for the user's domain registrars (TransIP and Epik). Use when the user asks about domains across registrars, "all my domains", which registrar holds a domain, renewal or expiry dates overall, or where nameservers point, without naming one registrar. Then hands off to the `transip` or `epik` skill for details or changes.
---

# Registrars (group of `transip` + `epik`)

| Registrar | Skill | Domains |
|---|---|---|
| TransIP | `transip` | `d44n.nl`, `vanudenelectronics.nl`, `vuelectronics.nl` |
| Epik | `epik` | `flashba.ng` |

Not at either registrar: `d44n.me` and `d44n.email` (check where they are registered before assuming).

## Use

```bash
node ~/.claude/skills/registrars/scripts/registrars.mjs   # merged read-only overview of both
```

- Read-only. It only calls each skill's `overview`.
- For details or any change, use the individual skill (`transip` or `epik`) and follow its permission rules: changes need an explicit "go" and `--yes`, and there are no delete, register or transfer commands.
- DNS records for all these domains live in Cloudflare (`cloudflare` skill), since every domain uses Cloudflare nameservers.
- Both APIs are IP-whitelisted (currently `84.41.199.83`). If a call fails on IP, both registrars need the new IP added.
