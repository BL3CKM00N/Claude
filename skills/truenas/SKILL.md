---
name: truenas
description: Inspect and manage the user's TrueNAS instance at storage.home.flashba.ng via its REST API: health overview, pools, datasets and usage, disks and temperatures, snapshots and snapshot tasks, SMB/NFS shares, services, alerts, cloud sync (Backblaze B2), replication, apps (Syncthing), VMs, users, jobs, updates. Use whenever the user mentions TrueNAS, the NAS, storage.home.flashba.ng, ZFS pools/datasets/snapshots, SMB shares, NAS backups, disk space or disk health on the NAS.
---

# TrueNAS skill

Programmatic access to the user's TrueNAS SCALE box.

## Access

- Base URL: `https://storage.home.flashba.ng` (LAN only). Self-signed cert, the script skips verification.
- **Always https.** TrueNAS revokes an API key the moment it is used over plain http, so the script refuses http URLs. Never curl this host with `http://`.
- Credentials: `~/.claude/credentials/truenas` (`TRUENAS_BASE_URL`, `TRUENAS_API_KEY`). Env vars override. Never print or cat that file.
- REST API v2.0 (`/api/v2.0/...`), Bearer auth. The REST layer is deprecated upstream in favour of the JSON-RPC websocket, and some endpoints have moved (e.g. snapshots are `pool/snapshot`, not `zfs/snapshot`). If a command 404s after an upgrade, check `raw` against `/api/v2.0/openapi.json`.

## Permission rules

- Read-only commands run freely without asking.
- **Ask the user for an explicit "go" first** for anything that changes state: `service start|stop|restart`, `snapshot-create`, `scrub-start`, `alert-dismiss`, `raw-post|put|delete`, dataset/share/user changes, updates, reboots. Then pass `--yes`. Approval is per action.
- Extra care: deleting datasets/snapshots, restarting `cifs` (drops active SMB sessions), anything on the `main` pool's encrypted datasets. Say what will be affected when asking.

## Helper script

`node ~/.claude/skills/truenas/scripts/truenas.mjs <command>` (no args prints the full list). Output redacts passwords, secrets, keys, tokens.

```bash
S=~/.claude/skills/truenas/scripts/truenas.mjs
node $S overview                  # START HERE: version, load, pools, services down, alerts, updates
node $S pools | pool <name>       # summary / full topology + error counts
node $S datasets [filter] | dataset <id>
node $S disks | temps
node $S snapshots [filter] [--limit N] | snapshot-tasks | scrubs
node $S smb [filter] | nfs | users | groups
node $S services [filter] | alerts [--all] | jobs [--all]
node $S cloudsync | replication | cron
node $S apps | app <name> | vms | network | updates | audit | ups
node $S netdata <graph>           # cpu, memory, load, arcsize, ...
node $S raw <path>                # any GET /api/v2.0/<path>
node $S service restart <name> --yes        # mutating, confirm first
node $S snapshot-create <dataset> <name> [--recursive] --yes
node $S scrub-start <pool> --yes
node $S raw-post|raw-put|raw-delete <path> ['<json>'] --yes
```

API reference: `https://storage.home.flashba.ng/api/docs/` (Swagger UI) and `/api/v2.0/openapi.json`.

## Instance layout (checked 2026-09-28)

- TrueNAS 25.10.2.1, runs as a **Proxmox VM** (QEMU) named `storage`: 4 vCPU (i5-7500), ~8 GB RAM. NICs: `ens18` 192.168.178.129 (modem side), `ens19` 10.0.1.101, `ens20` 192.168.1.100 (LAN).
- Pool `main`: single WD_BLACK SN770 2 TB NVMe (`nvme0n1`), ~1.8 TB, natively encrypted datasets, no redundancy (single disk). Weekly scrub Sunday 00:00.
- Datasets under `main`: pve-backups, CDN, Images, Archive, Videos, Docuements (sic), Phone, Notes. Each has an SMB share (no NFS). Periodic snapshot task on `main` (recursive, daily 01:00, 1 week retention).
- Cloud Sync task: Backblaze B2 push of `/mnt/main`.
- App: Syncthing. Services running: cifs, nfs. SSH stopped. No VMs.
- SMB users: d44n, proxmox, wsl, deployment (service accounts); `admin` is the login user.
- Known noise: `mail.send` jobs fail (no outgoing mail server configured), so alert emails never leave the box.
- Single-disk pool means no self-healing: the B2 cloud sync and `pve-backups` copies are the only redundancy. Flag any pool error or SMART issue seriously.

## Playbook

1. **"Is the NAS ok?"**: `overview`, then `alerts`, `pool main` (read/write/checksum errors), `temps`.
2. **Out of space**: `pools`, `datasets` (look at quotas vs. avail), `snapshots` for large `used` values.
3. **Share not reachable**: `services cifs`, `smb`, `users` (smb flag), `network`, then check the client side.
4. **Backup health**: `cloudsync` (state + finished), `snapshot-tasks`, `jobs`.
5. Report findings plainly, propose a fix, ask before changing anything.
