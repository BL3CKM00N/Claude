---
name: mailcow
description: Manage and inspect the user's Mailcow mail server (d44n.email) via its REST API: domains, mailboxes, aliases (catch-alls, forwards, DMARC report aliases), DKIM keys, container health, mail queue, Postfix/Dovecot/Rspamd/API logs, fail2ban/netfilter settings, and updates. Use whenever the user mentions Mailcow, the mail server, d44n.email, mailboxes, aliases, catch-all, forwarding, DKIM, DMARC report address, mail queue, mail not arriving/sending, or asks to add/change a mail domain, mailbox or alias.
---

# Mailcow skill

Programmatic access to the user's Mailcow instance (`mailcow: dockerized`, host `d44n.email`, ssh alias `mail`).

## Access

- The API key is IP-restricted to the mail host itself (`127.0.0.1` and `172.22.1.0/24`), so the helper never calls `https://d44n.email` directly. It runs `ssh mail 'curl -K -'` and calls `https://127.0.0.1/api/v1/...` from the host. Calling from the Mac is refused by design (HTTP 401 `api access denied for ip ...`).
- Credentials: `~/.claude/credentials/mailcow` (`MAILCOW_URL`, `MAILCOW_API_KEY`, optional `MAILCOW_SSH_HOST`, default `mail`). Env vars override. Never print or cat that file.
- The key and request bodies (including mailbox passwords) go over ssh stdin as a curl config, never as command arguments.
- The key is read/write. It lives in Mailcow's `api` table (Configuration > Access > API in the admin UI). It can be revoked or swapped for a read-only key there.

## Permission rules

- Read-only commands run freely.
- **Ask the user for an explicit "go" first** for everything under "Change" in the help output, then pass `--yes`. Approval is per action. Without `--yes` the helper only prints a dry run (passwords masked).
- **No delete commands, on purpose.** The helper blocks any `delete/...` endpoint. Tell the user to delete things in the Mailcow UI. Do not work around it via ssh and the database or `docker exec`.
- Mailbox passwords: never put them in chat or argv. Pipe them in with `--password-stdin` (from the user, or a generated one written to a file the user can read, never echoed). Minimum 12 characters.
- Changing DNS (DMARC, MTA-STS, DKIM records) is done with the `cloudflare` skill, not here.

## Helper script

`node ~/.claude/skills/mailcow/scripts/mailcow.mjs <command>` (no args prints the full list).

```bash
S=~/.claude/skills/mailcow/scripts/mailcow.mjs
node $S overview                  # START HERE: version, containers running, counts, queue
node $S containers | domains | mailboxes [domain] | aliases [filter] | alias-domains
node $S domain <name> | mailbox <addr> | alias <id> | dkim <domain>
node $S logs <postfix|dovecot|sogo|netfilter|rspamd-history|autodiscover|watchdog|acme|api> [count]
node $S queue | fail2ban
node $S raw <path>                # any GET /api/v1/<path>

# changes, confirm first:
node $S add-alias <address> <goto[,goto2]> [--comment txt] [--inactive] --yes
node $S edit-alias <id> [--goto a,b] [--active 0|1] [--comment txt] --yes
node $S add-domain <domain> [--description txt] [--mailboxes N] [--quota MiB] --yes
echo '<password>' | node $S add-mailbox <addr> --name "Full Name" --password-stdin [--quota MiB] --yes
node $S raw-post <path> '<json>' --yes     # non-delete endpoints only
```

API reference: `https://d44n.email/api/` (Swagger UI, needs a key in the UI) and `https://d44n.email/api/openapi.yaml`. Auth is a single scheme: `X-API-Key` header. Bodies are JSON; edits use `{"items":[id...],"attr":{...}}`.

## Layout (checked 2026-09-28)

- Mailcow `2026-09` (git `2026-09-33-g5159a18ef`) in `/opt/mailcow-dockerized` on Ubuntu 26.04, 18 containers. `MAILCOW_HOSTNAME=d44n.email` (an apex domain; `d44n.email` itself is NOT a mail domain, so `admin@d44n.email` cannot receive mail).
- Mail domains: `d44n.me`, `d44n.nl`, `flashba.ng`, `vanudenelectronics.nl`. Mailboxes: `email@d44n.me`, `email@d44n.nl`, `info@` and `no-reply@vanudenelectronics.nl`, `no-reply@` and `tactical@flashba.ng`. Each domain has a catch-all alias (`@domain`) to one mailbox.
- DKIM selector `dkim` on all four mail domains. DNS lives in Cloudflare (`cloudflare` skill).
- Host firewall: `ufw` (INPUT only) allows 22, 25, 80, 110, 143, 443, 465, 587, 993, 995, 4190 and 45876 from the VPS; Docker publishes the mail ports itself. `fail2ban` guards sshd. SSH is key-only.
- Backups: none configured (as of 2026-09-28). No Mailcow backup exists.
- Known open issue: all DMARC `rua` records point at `admin@d44n.email`, which bounces. A real report alias is still needed.

## Updating Mailcow (done 2026-09-28)

- `cd /opt/mailcow-dockerized && ./update.sh -f`, run detached (`setsid nohup ... &`, log to a file) so an ssh drop cannot kill it mid-update.
- The script asks "Do you want to proceed anyway? [y/N]" because the hostname is an apex domain. Feed exactly one `y` (`printf 'y\n' | ./update.sh -f`); with no stdin it exits without changing anything.
- Downtime is a few minutes; senders retry, the queue stays empty. Verify afterwards: `overview`, mail ports from outside (the VPS is a good vantage), SMTP STARTTLS on 587, web UI and `/SOGo/`.
- No backup was taken for the 2026-09 update (the user's call). Recommend `helper-scripts/backup_and_restore.sh` before the next one.

## Troubleshooting playbook

1. **Mail not arriving/sending**: `overview` (containers all running? queue?), `queue`, `logs postfix 100`, `logs rspamd-history 20`, `logs dovecot 50`. Check the sender's SPF/DKIM/DMARC with `dig` and the `cloudflare` skill.
2. **Mailbox/alias question**: `mailboxes`, `aliases <text>`, `alias <id>`.
3. **Certificate/ACME**: `logs acme 50`; web UI on 443 must answer for `d44n.email`.
4. **Bans / can't reach IMAP**: `fail2ban`; the host also runs its own `fail2ban` for sshd (`ssh mail 'fail2ban-client status sshd'`).
5. **API says `api access denied for ip ...`**: the call did not come from the mail host; run through the helper (ssh), not from the Mac.
6. Report findings plainly, propose a fix, and ask before changing anything.
