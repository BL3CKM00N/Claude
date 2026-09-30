---
name: opnsense
description: Troubleshoot and inspect the user's OPNsense router/firewall at router.home.flashba.ng (192.168.1.1) via its REST API: health overview, gateways, interfaces, routes, ARP/NDP, DHCP leases, DNS (Unbound/dnsmasq), WireGuard tunnel, firewall rules/states/live log, system logs, ping/DNS lookups from the router, firmware/packages. Use whenever the user mentions OPNsense, the router, firewall, internet/network being down or slow, DNS not resolving, DHCP/IP problems, WireGuard/VPN/VPS tunnel, port forwarding, blocked traffic, or anything on the home network (192.168.1.x).
---

# OPNsense troubleshooting skill

Programmatic access to the user's OPNsense instance for diagnosing network problems.

## Access

- Base URL: `http://router.home.flashba.ng` (plain **http**, port 80; https does not answer). Resolves to `192.168.1.1`, so it only works from inside the LAN (or via the tunnel).
- Credentials: `~/.claude/credentials/opnsense` (`OPNSENSE_BASE_URL`, `OPNSENSE_API_KEY`, `OPNSENSE_API_SECRET`). Env vars override. Never print or cat that file.
- The key belongs to **root**, so it can do anything. Be careful.

## Permission rules

- Read-only and diagnostic commands (everything except the ones below) run freely without asking.
- `ping`, `dns`, `traceroute` create short-lived diagnostic jobs on the router and clean up after themselves: fine to run freely.
- **Ask the user for an explicit "go" first** for anything that changes state: `service start|stop|restart`, `raw-post`, config changes (rules, aliases, DHCP, DNS, WireGuard, interfaces), firmware updates, reboots. Then pass `--yes`. Approval is per action, not blanket. Restarting `pf`, `routing`, `wireguard` or the WAN can cut the connection you are using, say so when asking.
- Never download the config backup (`core/backup/download`): it contains all secrets.

## Helper script

`node ~/.claude/skills/opnsense/scripts/opnsense.mjs <command>` (no args prints the full list). Output is redacted (private keys, passwords, PSKs, secrets, tokens are masked).

```bash
S=~/.claude/skills/opnsense/scripts/opnsense.mjs
node $S overview                 # START HERE: version, uptime, mem, disk, gateways, down services, WG, status msgs
node $S system | top | services | firmware | packages [filter] [--all] | check-updates
node $S interfaces | ifstats | traffic | gateways | routes | arp | ndp | leases
node $S wireguard                # peers, last handshake, rx/tx
node $S dns <host>               # lookup from the router (A/AAAA/MX + which server answered)
node $S rdns <ip> | dns-stats
node $S ping <host> [--seconds N] [--source ip] [--v6] [--size bytes]
node $S traceroute <host> [--proto icmp|udp]   # NOTE: usually returns "timeout reached", unreliable
node $S rules [filter]           # rule id -> description (fwlog "label" is the description)
node $S states [filter] [--limit N]           # pf state table, filter matches ip/port
node $S pftop [filter] [--limit N]            # top connections by bytes
node $S pf-info | aliases | alias <name> | mfw-rules
node $S fwlog [filter] [--action block|pass] [--limit N] [--scan N]   # live filter log, newest first
node $S log <name> [--search txt] [--severity Error] [--limit N] [--module core]
      # names: system gateways resolver dnsmasq wireguard audit configd boot filter routing ntpd lighttpd pkg
node $S raw <path>               # any GET /api/<path>
node $S raw-diag <path> '<json>' # POST to search/query/log/get endpoints (read-only)
node $S service restart <name> [id] --yes     # mutating, confirm first
node $S raw-post <path> '<json>' --yes         # mutating, confirm first
```

API reference: https://docs.opnsense.org/development/api.html (module/controller/command; `search_*` endpoints want POST `{"current":1,"rowCount":-1,"searchPhrase":""}`, GET on them often returns 400 "Invalid JSON syntax").

## Network layout (checked 2026-09-28)

- OPNsense 26.1.2 (FreeBSD 14.3) as a **Proxmox VM** (QEMU, 1 vCPU, 2 GB RAM, ZFS 7 GB). Hostname `OPNsense.internal`.
- **WAN** `vtnet0`: DHCP `192.168.178.82/24` behind an ISP modem/router (Sagemcom, `192.168.178.1`), so double NAT. Also has IPv6 via DHCPv6 (`2a02:a211:29e:9a00::/64`).
- **LAN** `vtnet1`: `192.168.1.1/24`. DHCP + DNS forwarding by **dnsmasq** (ISC/Kea plugins present but unused); **Unbound** is the resolver on port 53.
- **WireGuard** `wg0` (instance `wg-vps`, interface `WireGuard_GW`/opt1): `10.0.2.2/24` to peer `vps` at `94.75.223.130:51820` (tunnel IP `10.0.2.1`), AllowedIPs `0.0.0.0/0`. Routes `0.0.0.0/1` + `128.0.0.0/1` point into wg0, so **all IPv4 internet traffic egresses via the VPS**; WAN default route only carries the tunnel itself and a few host routes. Inbound services likely arrive from the VPS through the tunnel (e.g. `10.0.2.1 -> 192.168.1.115:443`).
- LAN hosts (Proxmox VMs): `192.168.1.107` homeassistant, `192.168.1.115` deployment (Dokploy host), `192.168.1.145` tailscale.
- Firewall rules are in the legacy GUI (the new `firewall/filter` API returns none). Default "allow LAN to any" is active.
- VPS side (`ssh proxy`, Ubuntu): `wg-quick@wg0`, `/etc/wireguard/wg0.conf`, peer AllowedIPs `10.0.2.2/32, 192.168.1.0/24`, MASQUERADE out eth0 and DNAT 80/443 -> `192.168.1.115`. The VPS has no Endpoint for the home peer, so only the router can bring the tunnel back up.
- Known issue (found 2026-09-28): tunnel drops coincide with bursts of `wg0: loop detected` in `log wireguard`. Cause: no static host route for `94.75.223.130` via WAN, so `0.0.0.0/1` sends the encrypted packets back into wg0. Trigger: WAN IPv6 churn (`New IPv6 on vtnet0` in `log configd`, ~85/hour). Check `routes | grep 94.75.223.130` first when the tunnel is down.
- Fixed 2026-09-28 ~18:56 UTC: static route `94.75.223.130/32` via `WAN_DHCP` added (uuid 8ef1e530-bc46-484e-a62e-0bc082c7f95f, via API) and the user set WAN IPv6 Configuration Type to None in the GUI. A single `loop detected` line during a WAN reapply is expected and self-heals; a sustained burst means the fix regressed.
- Observed at setup: IPv6 ping from the router to google.com gave 100% loss while IPv4 was fine. Could be a real IPv6 problem, worth checking if IPv6 comes up.

## Troubleshooting playbook

1. **"Internet down/slow"**: `overview` -> gateways online? WG peer handshake < ~2 min? Then `ping 10.0.2.1` (tunnel), `ping 94.75.223.130` (VPS over WAN), `ping 192.168.178.1` (modem), `ping 1.1.1.1`. Break point tells you the layer: modem/ISP, WAN, tunnel/VPS, or DNS. Check `log wireguard` and `log gateways`. `ifstats` for errors/drops (wg0 has some historical oerr).
2. **DNS**: `dns <host>` from router, `log resolver --limit 50`, `services` (unbound/dnsmasq running?), `dns-stats`.
3. **Device has no IP / wrong IP**: `leases`, `arp`, `log dnsmasq --search <mac-or-host>`.
4. **Traffic blocked / port forward not working**: `fwlog <ip> --action block`, match `label` with `rules <text>`; `states <ip>` to see if connections exist and which rule/NAT they hit; remember traffic from the VPS arrives via wg0 from `10.0.2.1`.
5. **Router itself unhealthy**: `system`, `top`, `log system --severity Error`, `firmware` / `check-updates`.
6. Report findings plainly, propose a fix, and ask before changing anything.
