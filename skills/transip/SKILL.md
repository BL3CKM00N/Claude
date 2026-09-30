---
name: transip
description: Manage and inspect the user's domains at registrar TransIP via its REST API v6: list domains, renewal dates, nameservers, DNSSEC, contacts, transfer lock, DNS records on TransIP nameservers, and domain availability. Use whenever the user mentions TransIP, the registrar, nameservers, domain renewal/expiry, pointing a domain at Cloudflare, DNSSEC DS records, or the domains d44n.nl, vanudenelectronics.nl or vuelectronics.nl at the registrar level.
---

# TransIP skill

Programmatic access to the user's TransIP account (login `DaanVU`, API v6 at `https://api.transip.nl/v6`).

## Access

- Credentials: `~/.claude/credentials/transip` (`TRANSIP_LOGIN`, `TRANSIP_KEY_FILE`) and the RSA private key in `~/.claude/credentials/transip.key`. Never print or cat either.
- Auth: the helper signs a JSON body with RSA-SHA512 and gets a 5 minute bearer token. Reads use a read-only token, changes a read/write token. Tokens are never printed or stored.
- The key pair is a global key and is **IP-whitelisted** in the TransIP panel (Account > API). Whitelisted: `84.41.199.83`. If the IP changes the API answers `401 Remote IP is not authorized ... called from IP x.x.x.x`: tell the user which IP to add.

## Permission rules

- Read-only commands run freely.
- **Ask for an explicit "go" first** for everything under "Change", then pass `--yes`. Approval is per action. Without `--yes` the helper prints a dry run.
- **No delete, register, transfer or auth-code commands, on purpose.** Tell the user to do these in the TransIP panel. `raw-*` blocks auth-code and transfer paths.
- Changing nameservers can take a domain offline. Before `set-nameservers`, confirm the new provider already has the zone, and check DNSSEC (`dnssec <name>`): a stale DS record at the registrar breaks resolution.
- DNS for domains on Cloudflare nameservers is managed with the `cloudflare` skill, not here. `dns` on TransIP only shows records if the domain uses TransIP nameservers.

## Helper script

`node ~/.claude/skills/transip/scripts/transip.mjs <command>` (no args prints the full list).

```bash
S=~/.claude/skills/transip/scripts/transip.mjs
node $S overview                  # START HERE: renewal dates, lock, nameservers per domain
node $S domains | domain <n> | nameservers <n> | dns <n> | dnssec <n> | contacts <n>
node $S availability <name>
node $S raw <path>                # any GET /v6/<path>

# changes, confirm first:
node $S set-nameservers <n> ns1,ns2 --yes
node $S dns-add <n> <record> <type> <content> [--ttl 3600] --yes
node $S dns-update <n> <record> <type> <content> [--ttl 3600] --yes
node $S raw-post|raw-patch|raw-put <path> '<json>' --yes
```

API reference: `https://api.transip.nl/rest/docs.html`.

## Layout (checked 2026-09-29)

- Domains: `d44n.nl` (renews 2027-02-09), `vanudenelectronics.nl` and `vuelectronics.nl` (both 2027-04-13). No transfer locks.
- All three use Cloudflare nameservers, so their TransIP DNS zones are empty. Real DNS lives in Cloudflare (`cloudflare` skill).
- `d44n.me`, `flashba.ng` and `d44n.email` are not on this TransIP account.

## Troubleshooting playbook

1. **401 IP not authorized**: add the reported IP in the TransIP panel (Account > API), or `curl https://api.ipify.org` to check the current one.
2. **401 other / signature errors**: key pair revoked or login wrong; check `~/.claude/credentials/transip`.
3. **Domain not resolving after a nameserver change**: `nameservers <n>`, `dnssec <n>`, then `dig +trace`.
4. Report findings plainly, propose a fix, and ask before changing anything.
