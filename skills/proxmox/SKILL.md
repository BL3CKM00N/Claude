---
name: proxmox
description: Manage the user's Proxmox VE host at server.home.flashba.ng:8006 via its REST API: overview of node health, list VMs and LXC containers, guest status/config, start/stop/shutdown/reboot, snapshots and rollback, vzdump backups, change CPU/RAM/config, grow disks, guest-agent IPs, storage, disks/ZFS/SMART, host network, tasks and logs. Use whenever the user mentions Proxmox, PVE, "the server", a VM or container (opnsense, homeassistant, deployment, storage, tailscale) or a VMID, or asks to start/stop/restart/resize/snapshot/back up a VM.
---

# Proxmox skill

Programmatic access to the user's Proxmox VE host (single node `server`).

## Access

- Base URL: `https://server.home.flashba.ng:8006` (valid Let's Encrypt cert). Same box as `ssh server` (root).
- Credentials: `~/.claude/credentials/proxmox` (`PROXMOX_BASE_URL`, `PROXMOX_TOKEN_ID`, `PROXMOX_TOKEN_SECRET`). Env vars override. Never print or cat that file.
- Token `root@pam!claude`, privilege separation ON, so it only has the permissions granted to the token itself via ACL. If commands return `403 Permission check failed` or "no guests visible", the token lacks ACLs; the fix (run on the host, needs the user's go) is `pveum acl modify / --tokens 'root@pam!claude' --roles Administrator` (or a narrower role like `PVEAuditor` for read-only).

## Permission rules

- Read-only commands run freely.
- **Ask for an explicit "go" first** for everything under "Mutating" in the help output, then pass `--yes`. Approval is per action. Without `--yes` the script only prints a dry-run of what it would do.
- Say so when asking if an action can cut connectivity: VM 125 `opnsense` is the router (stopping/rebooting it takes down the whole LAN, the VPS tunnel and likely this API), VM 225 `deployment` hosts Dokploy and all public sites.
- **Never permanently delete** anything (destroy a VM/CT, delete snapshots, delete backup files, remove disks). The script deliberately has no delete commands; tell the user to do those themselves in the web UI.
- `rollback` discards everything since the snapshot: spell that out when asking.
- SSH (`ssh server`) is available for things the API cannot do; same approval rules apply.

## Helper script

`node ~/.claude/skills/proxmox/scripts/proxmox.mjs <command>` (no args prints the full list). Guests can be referenced by VMID or name.

```bash
S=~/.claude/skills/proxmox/scripts/proxmox.mjs
node $S overview                    # START HERE: node cpu/mem/disk, all guests, storage, failed tasks
node $S list | status <vm> | config <vm> [--pending]
node $S agent <vm> network          # VM IPs via qemu-guest-agent (interfaces <ct> for LXC)
node $S rrd <vm|server> --timeframe day
node $S storage [id] | disks | smart /dev/sda | network | services | updates
node $S tasks [vmid] [--errors] | task <upid> | syslog [filter] | journal [filter]
node $S snapshots <vm> | backups [vm] | backup-jobs | backup-status
node $S raw <path>                  # any GET /api2/json/<path>

# mutating, confirm first:
node $S power <start|stop|shutdown|reboot|reset|suspend|resume> <vm> --yes
node $S snapshot <vm> <name> [--description txt] --yes
node $S rollback <vm> <name> --yes
node $S backup <vm> [--storage id] [--mode snapshot] --yes
node $S set <vm> memory=4096 cores=2 --yes     # prints old -> new, reports pending-until-reboot keys
node $S resize <vm> scsi0 +10G --yes
node $S raw-post <path> '<json>' --yes | raw-put <path> '<json>' --yes
```

Mutating commands wait for the Proxmox task and print its log tail and exit status (`--no-wait` to skip, `--timeout s`).

API reference: https://pve.proxmox.com/pve-docs/api-viewer/

## Layout (checked 2026-09-28)

- Proxmox VE 9.2, single node `server`.
- Guests: VM 125 `opnsense` (router, 2 GB), VM 150 `homeassistant` (4 GB), VM 225 `deployment` (Dokploy host, 8 GB, 192.168.1.115), VM 300 `storage` (8 GB), CT 100 `tailscale` (192.168.1.145). See the `opnsense` skill for the network side.
