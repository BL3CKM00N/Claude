---
name: dokploy
description: Interact with the user's self-hosted Dokploy instance at deployment.home.flashba.ng:3000, monitor backup health across all projects/services, list backup files in object storage, trigger manual backups, restore databases, and operate other Dokploy resources via its tRPC API. Use this skill whenever the user asks anything related to Dokploy, deployment.home.flashba.ng, backup health, restoring a database/service, checking which services have backups configured, manual backup triggers, or operations on projects/applications/databases/composes hosted there.
---

# Dokploy operator skill

This skill gives Claude programmatic access to the user's Dokploy instance. Their primary use case is **backup monitoring and restoration**, but the helper exposes the full Dokploy API surface so any operation is reachable.

## What you can do

Read-only (run without confirmation):
- Enumerate projects, environments, and every service (apps, DBs, composes).
- List configured backups per service.
- List/walk backup files in any destination (S3-compatible).
- Cross-reference configured backups against actual files in storage to spot stale or missing backups.
- Identify Dokploy webserver/self-backups separately from per-service backups.
- Inspect deployments, logs, environment variables, etc. via raw API calls.

Mutating (always confirm with the user FIRST, then pass `--yes`):
- Trigger a manual backup.
- Create / update / delete backup configs.
- Start, stop, redeploy, or delete services.
- Anything else that changes state.

(Restoring a backup is **not** an API action on this Dokploy version, it's done in the web UI. See the Restore workflow below; the helper only helps you find the right backup file.)

The user has explicitly authorized you to call any Dokploy API. The line they drew is: **be critical, decide for yourself when to ask permission**. Read-only is fine without asking. Anything that mutates production state, especially restores, deletes, env-var changes, and service redeploys, needs an explicit "go" from them in the current turn. Do not assume blanket approval carries across turns or actions.

## Configuration

Credentials live in `~/.claude/credentials/dokploy` (chmod 600) as `KEY=VALUE` lines:

```
DOKPLOY_BASE_URL=http://deployment.home.flashba.ng:3000
DOKPLOY_API_KEY=...
```

The helper reads this automatically; env vars with the same names override it. Never print, cat or echo this file. Note the instance is plain **http** on port 3000 (https does not answer).

Instance facts (checked 2026-09-28): Dokploy v0.30.7, no remote servers (everything runs on the Dokploy host itself), and **no backup destinations configured yet**, so every DB currently reports `no-backup-config`. Projects include AuxRoom, Clarijs Transport Begeleiding, Van Uden Electronics, Dashboard and Beszel.

## The helper script

Use `node ~/.claude/skills/dokploy/scripts/dokploy.mjs <command>` for everything. **Run it with no args to print the full command list**, most operations are first-class commands now, so reach for `raw` only for the niche routers in `references/api.md`.

`<type>` = `application` | `compose` | `postgres` | `mariadb` | `mysql` | `mongo` | `redis` | `libsql`.

**All output is passed through a recursive secret-redactor** (masks any `password`/`secret`/`token`/`apiKey`/`privateKey`/… field, AND scrubs secret `KEY=value` lines inside `env`/`buildArgs`/`composeFile` blobs). So detail/env/logs output is safe to show in chat. Only `raw … --raw-secrets` returns plaintext, never paste that.

```bash
# ---- Discover / read (no confirmation) ----
node dokploy.mjs overview            # one-shot board: services + domains + backups
node dokploy.mjs projects            # project tree
node dokploy.mjs services            # flat list (id, type, appName, status)
node dokploy.mjs app <id>            # application detail (redacted)
node dokploy.mjs service <type> <id> # detail for any service type
node dokploy.mjs db <type> <id>      # DB detail
node dokploy.mjs compose <id>        # compose detail
node dokploy.mjs logs <type> <id>    # container/build logs
node dokploy.mjs env get <type> <id> # env vars (secrets masked)
node dokploy.mjs deployments <type> <id>   # deploy history
node dokploy.mjs deploy-logs <deploymentId>
node dokploy.mjs queue               # current deploy queue
node dokploy.mjs domains <type> <id>
node dokploy.mjs destinations        # S3 destinations (redacted)
node dokploy.mjs servers | notifications | registries   # (all redacted)
node dokploy.mjs version | health
node dokploy.mjs backups-status [--max-age-hours 30]     # backup health, see below
node dokploy.mjs walk-files <destinationId> [<path>]
node dokploy.mjs backup-info <backupId>

# ---- Mutate (confirm with user, THEN add --yes) ----
node dokploy.mjs deploy   <type> <id> --yes    # also: redeploy|start|stop|reload|rebuild
node dokploy.mjs env set  <type> <id> "<envString>" --yes
node dokploy.mjs manual-backup <backupId> --yes

# ---- Escape hatch, any of the 58 tRPC routers ----
node dokploy.mjs raw <router>.<procedure> ['<jsonInput>']              # GET (redacted)
node dokploy.mjs raw-mutation <router>.<procedure> '<jsonInput>' --yes # POST
```

For mutations, the script refuses to act without `--yes` and prints what it would do. That's intentional, it forces a confirmation step in your flow.

## How backup health is computed

`backups-status` produces a JSON report. Read it carefully, there are nuances:

1. **`services[]`**, every database/compose, with its configured backups and the latest matching file in storage. The status field is one of:
   - `ok`, at least one file exists and is newer than `--max-age-hours` (default 30).
   - `stale`, files exist but the latest is older than the threshold.
   - `no-files-found`, backup is configured but nothing in storage (or filenames don't match the timestamp pattern, investigate before alarming).
   - `no-backup-config`, service has no configured backup. May or may not be intentional; flag it but don't assume it's wrong.
   - `error`, couldn't fetch detail; report the error message.

2. **`webserverBackups[]`**, top-level folders whose files all begin with `webserver-backup-`. These are the Dokploy instance's self-backups (panel + db). Treat as a separate category. The `backup-connect-multi-byte-sensor-lgnehl` folder on the user's instance is the active one (hourly cadence as of last check).

3. **`orphanFolders[]`**, top-level folders that don't match any live service AND aren't webserver backups. Usually means a service was deleted but its backup files were left behind. Worth mentioning to the user, never auto-cleaned.

4. **Filename timestamps are the only freshness signal.** The Dokploy listBackupFiles endpoint returns `ModTime: ""` for everything, empty string. Freshness is parsed from the filename:
   - `2026-05-05T02-00-00-177Z.sql.gz`, DB backup, ms precision.
   - `2026-04-27T21-40-03Z.tar.gz`, volume backup, no ms.
   - `webserver-backup-2026-05-03T19-00-00-179Z.zip`, webserver backup.
   If a file's name doesn't match either pattern, it's silently skipped from age calculations, so a `no-files-found` with a non-zero `fileCount` means the parser couldn't read timestamps. Inspect the raw filenames with `walk-files` before drawing conclusions.

## Workflows

### "Check my backups" / "is alles goed?"

1. Run `backups-status` and read the summary first.
2. Surface anything `stale`, `no-files-found`, or `error`. Mention `no-backup-config` only if it looks important (e.g., a production DB without backups).
3. Show the latest backup age for each service the user explicitly asked about.
4. Mention webserver-backup freshness once, it's easy to forget Dokploy is also backing itself up.
5. Don't dump the full JSON unless the user asks. A short table or bullet list is what they want.

### "Restore X" / "ik moet Y terugzetten"

Restore is the highest-risk action. Slow down and confirm.

**Note (verified against this instance, Dokploy v0.30.7):** the tRPC API exposes **no restore endpoint**, there is no `*.restoreBackup`. The `backup` router only has create/update/remove, `manualBackup*`, and `listBackupFiles`. Restoring a database is done **through the Dokploy web UI** (open the service → Backups → restore the chosen file), not via this helper. Older docs that reference `postgres.restoreBackup` etc. do not apply here.

What the helper CAN do to support a restore:
1. Identify the target service (DB or compose) and its destination.
2. List backup files for that service: `walk-files <destinationId> <appName>/`, show the user the candidate files, most recent first, so they pick the right one in the UI.
3. Make clear that restoring over a live production DB destroys current data.
4. After the user restores in the UI, verify: re-fetch the service detail (`db <type> <id>`) and check status; ask them to validate at the application level.

If a future Dokploy version adds a restore endpoint, discover it with `raw <router>.<procedure> '{}'` (read the zod error for required fields) before automating it, do NOT assume the old `*.restoreBackup` shape.

### "Trigger a backup now"

1. Find the `backupId` (use `services` + `db <type> <id>` to read `backups[]`, or `backup-info <id>` if you have it).
2. Tell the user what you're about to do and which backup config (schedule, destination).
3. Run `manual-backup <backupId> --yes` after confirmation.
4. Wait a moment, then `walk-files` the destination to verify a new file appeared.

### "Deploy / restart X" / "check the logs of Y"

These are first-class now, no `raw` needed:

1. Find the service: `services` (or `overview`) → note its `type` and `id`.
2. Read before acting: `logs <type> <id>`, `deployments <type> <id>`, `env get <type> <id>`.
3. Deploy/restart is a mutation, confirm with the user, then:
   `deploy <type> <id> --yes` (or `redeploy`/`start`/`stop`/`reload`/`rebuild`).
4. After a deploy, tail it: `deployments <type> <id>` → grab the newest `deploymentId` → `deploy-logs <deploymentId>`, or watch `queue`.

### General Dokploy operations

For anything not covered by a command, use `raw` (read) / `raw-mutation` (write). There are **58 routers**, `references/api.md` has the full procedure map so you rarely have to probe blindly. Quick discovery: `raw <router>.<procedure> '{}'` returns a zod error listing the required fields.

## Conventions

- Treat `applicationStatus`/`composeStatus` of `done` as healthy. `idle` means not deployed yet. `error` means the last deployment failed; check `deployments[]` for context.
- Service identifiers vary: `applicationId`, `composeId`, `mariadbId`, etc. The helper handles this, when calling `raw`, pass the right field name in the JSON input.
- The `appName` field is the slug used as the top-level prefix in object storage. It's only on the detail responses, not the project listing.
- Destinations may contain S3 secrets in API responses; the helper redacts them on `destinations` output. If you ever pipe `raw destination.all` through directly, be aware secrets are present, don't paste that to chat.

## When to ask before acting

Default to asking when:
- The action mutates production state (deploy, restart, restore, delete, env change).
- The user's request is ambiguous about which service/environment to target.
- An "obvious" interpretation would cost something (extra storage costs, extra restore time, downtime).

Skip the question when:
- It's a pure read, even if it touches many endpoints.
- The user just gave explicit permission for this exact action in this turn.

When in doubt, describe what you're about to do in one sentence and wait for "ja" / "go" / similar.

## See also

- `references/api.md`, endpoint cheatsheet, auth, gotchas.
- `references/backup-paths.md`, the layout of backup files in object storage.
