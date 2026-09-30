---
name: cloudflare
description: Manage DNS records for the user's domains on Cloudflare: list zones, view/add/update/delete DNS records (A, AAAA, CNAME, MX, TXT, etc.), toggle the orange-cloud proxy, and export zone files. Use whenever the user mentions Cloudflare, DNS records, pointing a domain/subdomain somewhere, setting up email records (MX/SPF/DKIM/DMARC), domain verification TXT records, or anything about their domains' DNS.
---

# Cloudflare DNS

Everything goes through `scripts/cloudflare.py`, which only uses the Python standard library. Run it like this:

```bash
python3 ~/.claude/skills/cloudflare/scripts/cloudflare.py <command> ...
```

Credentials are read from `~/.claude/credentials/cloudflare` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) or the matching env vars. **Never print, cat, or echo the token**, and never write it anywhere else.

## Commands

| Command | Purpose |
|---|---|
| `verify` | Check the token works |
| `zones` | List domains (zones) the token can see |
| `list <zone> [--type T] [--name N] [--content C]` | List records (filters optional) |
| `get <zone> <record-id>` | Full JSON for one record |
| `add <zone> --type --name --content [--ttl] [--proxied on/off] [--priority] [--comment]` | Create a record |
| `upsert <zone> --type --name --content [...]` | Create, or update the single existing record with that type+name |
| `update <zone> (--id ID \| --match-type T --match-name N [--match-content C]) [--content ...] [--ttl] [--proxied] ...` | Change fields on one record (unspecified fields are kept) |
| `delete <zone> (--id ID \| --match-...) [--yes]` | Dry run by default; `--yes` actually deletes |
| `export <zone> [-o file]` | BIND zone file backup |

- `<zone>` is the domain name (`example.com`) or zone ID.
- `--name`: use `@` for the apex, `www` for a subdomain, or give a full FQDN.
- `--ttl 1` means automatic (the default).
- `--proxied` only applies to A, AAAA and CNAME records.
- Put `--json` before the command to get machine-readable output, e.g. `cloudflare.py --json list example.com`.

## Workflow rules

1. **Look before you change anything.** Run `list` for the zone (filtered by name/type) before any add, update or delete, so you can see what is already there and avoid duplicates or conflicts. For example, a CNAME can't share a name with other records.
2. **Confirm destructive or disruptive changes with the user** before running them. That covers deleting records, changing or removing MX/NS records, changing the apex A/AAAA/CNAME, and flipping the proxy on records that are live. Show the before and after.
3. For deletes, run a dry run first (without `--yes`), show the user the output, then run it with `--yes` once they confirm.
4. Before a large batch of changes, run `export <zone> -o <zone>-backup-<date>.txt` as a backup.
5. After making changes, `list` again to confirm them and report what changed.

## Common recipes

- Point the apex to a server: `upsert example.com --type A --name @ --content 1.2.3.4 --proxied on`
- Point `www` to the apex: `upsert example.com --type CNAME --name www --content example.com --proxied on`
- Vercel: A `@` → `76.76.21.21`, CNAME `www` → `cname.vercel-dns.com`, proxy **off**
- Netlify: CNAME `www` → `<site>.netlify.app`, proxy off
- GitHub Pages: A `@` → 185.199.108.153 / .109.153 / .110.153 / .111.153, CNAME `www` → `<user>.github.io`
- Google Workspace MX: `add --type MX --name @ --content smtp.google.com --priority 1`
- SPF: `add --type TXT --name @ --content "v=spf1 include:_spf.google.com ~all"` (keep one SPF record per name: merge into an existing one rather than adding a second)
- DMARC: `add --type TXT --name _dmarc --content "v=DMARC1; p=none; rua=mailto:you@example.com"`
- Verification TXT: `add --type TXT --name @ --content "<token from provider>"`

When a hosting provider issues SSL through HTTP validation, the proxy usually needs to be **off** (grey cloud) for that to work. Mention this whenever you're setting up records for an external host.

## Errors

- `Zone not found`: the token has no access to that zone. Run `zones` to see which ones it can reach.
- Code 10000 / auth error: the token lacks permissions. It needs **Zone:Read** and **DNS:Edit** for the relevant zones. The user can fix this under Cloudflare dashboard → API Tokens.
- 81053/81057 (record already exists / conflict): `list` the name and decide with the user whether to update the existing record.
