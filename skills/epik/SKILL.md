---
name: epik
description: Inspect the user's domains at registrar Epik via its User API v2: list domains, expiry, lock and auto-renew status, nameservers, WHOIS/privacy contacts, and DNS records on Epik nameservers. Use whenever the user mentions Epik, the registrar for flashba.ng, or nameservers, renewal or expiry of a domain registered at Epik.
---

# Epik skill

Programmatic access to the user's Epik account (User API v2, `https://usersapiv2.epik.com/v2`).

## Access

- Credentials: `~/.claude/credentials/epik` (`EPIK_SIGNATURE`). Never print or cat it. The signature is passed as a `SIGNATURE` query parameter; do not log full URLs.
- Epik needs two things: a valid signature and a **whitelisted source IP** (Epik profile > API Settings). Whitelisted at setup: `84.41.199.83`. If the IP changes, calls fail; tell the user to add the new IP (`curl https://api.ipify.org`).
- The signature acts as a password. It can be regenerated or IP entries removed in API Settings.
- Rate limits: 150/min for check/bulk calls, 30/min for set/create calls.

## Permission rules

- Read-only commands run freely.
- **Ask for an explicit "go" first** for `raw-post`/`raw-put`, then pass `--yes`. Without `--yes` it prints a dry run.
- **No delete commands, on purpose.** Tell the user to do deletes, registrations and transfers in the Epik panel.
- DNS for `flashba.ng` is on Cloudflare nameservers: manage records with the `cloudflare` skill. Changing nameservers has no dedicated command (endpoint not confirmed); do it in the Epik panel, or confirm the endpoint in `https://docs-userapi.epik.com/v2/` first.

## Helper script

`node ~/.claude/skills/epik/scripts/epik.mjs <command>` (no args prints the list).

```bash
S=~/.claude/skills/epik/scripts/epik.mjs
node $S overview            # START HERE
node $S records <domain> | whois <domain> | domains
node $S raw <path>          # any GET /v2/<path>
node $S raw-post|raw-put <path> '<json>' --yes   # confirm first
```

Known working GETs: `domains` (paged), `domains/<d>/records`, `domains/<d>/whois`. `domains/<d>`, `/nameservers`, `/dnssec` and `/contacts` return 404.

## Layout (checked 2026-09-29)

- Only domain on the account: `flashba.ng`, registered 2021-07-05, expires 2027-07-05, auto-renew **off**, locked. Nameservers `dora.ns.cloudflare.com` and `rayden.ns.cloudflare.com`. WHOIS privacy is on.
- The Epik-side records (A `209.196.146.115`, CAA) are leftovers from Epik's default zone, inactive since the domain uses Cloudflare.

## Troubleshooting

1. **HTTP 4xx or "not authorized"**: IP not whitelisted or signature regenerated.
2. **"endpoint not found"**: the path does not exist in v2; check the docs.
3. Report plainly and ask before changing anything.
