#!/usr/bin/env node
// OPNsense CLI helper for troubleshooting. Reads ~/.claude/credentials/opnsense
// (OPNSENSE_BASE_URL, OPNSENSE_API_KEY, OPNSENSE_API_SECRET), env vars override.
//
// Read-only / diagnostic commands run freely. Commands that change router state
// (service start/stop/restart, raw-post) require --yes; without it they only
// print what they WOULD do.
//
// All output passes through a recursive redactor that masks private keys,
// passwords, secrets, PSKs and tokens. Public keys are left alone.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "opnsense");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const baseUrl = (pick("OPNSENSE_BASE_URL") || "").replace(/\/+$/, "");
  const key = pick("OPNSENSE_API_KEY");
  const secret = pick("OPNSENSE_API_SECRET");
  if (!baseUrl || !key || !secret) {
    console.error(`Could not load OPNsense config: set OPNSENSE_BASE_URL, OPNSENSE_API_KEY, OPNSENSE_API_SECRET in ${file}`);
    process.exit(2);
  }
  return { baseUrl, auth: "Basic " + Buffer.from(`${key}:${secret}`).toString("base64") };
}

const cfg = loadConfig();

async function api(method, path, body, { timeoutMs = 60000 } = {}) {
  const url = `${cfg.baseUrl}/api/${path.replace(/^\/+/, "")}`;
  const init = { method, headers: { authorization: cfg.auth, accept: "application/json" } };
  if (method === "POST") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)}`);
  return data;
}
const get = (p, o) => api("GET", p, undefined, o);
const post = (p, b, o) => api("POST", p, b, o);

// ---- redaction ----
const SECRET_KEY = /(priv(ate)?[-_]?key|privkey|secret|passw(or)?d|psk|pre[-_]?shared|apikey|api_key|token|authkey|community)/i;
function redact(v, k = "") {
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") {
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = redact(vv, kk);
    return o;
  }
  if (SECRET_KEY.test(k) && !/public/i.test(k) && v !== "" && v != null && typeof v !== "boolean") return "***";
  return v;
}
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(redact(x), null, 2));

// ---- arg parsing ----
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=");
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
const [cmd, ...args] = pos;
const limit = Number(flags.limit || 50);

function need(n, usage) {
  if (args.length < n) { console.error(`usage: ${usage}`); process.exit(1); }
}
function confirm(desc) {
  if (!flags.yes) {
    console.error(`[dry-run] would: ${desc}\nRe-run with --yes after the user confirms.`);
    process.exit(3);
  }
  console.error(`[mutating] ${desc}`);
}
function table(rows, cols) {
  if (!rows.length) return "(none)";
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  ");
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), ...rows.map(line)].join("\n");
}
const safe = (p) => p.catch((e) => ({ __error: e.message }));

// ---- commands ----
const commands = {
  async overview() {
    const [fw, info, time, res, disk, svc, gw, wg, pf, sysstat] = await Promise.all([
      safe(get("core/firmware/status")),
      safe(get("diagnostics/system/system_information")),
      safe(get("diagnostics/system/system_time")),
      safe(get("diagnostics/system/system_resources")),
      safe(get("diagnostics/system/system_disk")),
      safe(get("core/service/search")),
      safe(get("routes/gateway/status")),
      safe(get("wireguard/service/show")),
      safe(get("diagnostics/firewall/pf_statistics/info")),
      safe(get("core/system/status")),
    ]);
    const lines = [];
    lines.push(`Host: ${info.name ?? "?"}  |  ${(info.versions || []).join(" / ")}`);
    lines.push(`Uptime: ${time.uptime ?? "?"}  (boot ${time.boottime ?? "?"}, config changed ${time.config ?? "?"})`);
    if (fw.product) lines.push(`Firmware: ${fw.product.product_version ?? fw.product.CORE_PKGVERSION} (next series ${fw.product.CORE_NEXT ?? "?"}), status: ${fw.status_msg || fw.status || "n/a"}`);
    if (res.memory) lines.push(`Memory: ${res.memory.used_frmt}/${res.memory.total_frmt} MB used (${res.memory.arc_txt || ""})`);
    for (const d of disk.devices || []) if (["/", "/var", "/tmp"].includes(d.mountpoint) || d.used_pct >= 80) lines.push(`Disk ${d.mountpoint}: ${d.used}/${d.blocks} (${d.used_pct}%)`);
    const st = pf.info?.["state-table"]?.["current-entries"]?.total;
    if (st !== undefined) lines.push(`PF states: ${st}`);
    lines.push("", "Gateways:");
    for (const g of gw.items || []) lines.push(`  ${g.name.padEnd(16)} ${g.address.padEnd(28)} ${g.status_translated}  loss=${g.loss} delay=${g.delay}`);
    lines.push("", "Services not running:");
    const down = (svc.rows || []).filter((s) => !s.running);
    lines.push(down.length ? down.map((s) => `  ${s.name} (${s.description})`).join("\n") : "  (all running)");
    lines.push("", "WireGuard:");
    for (const r of wg.rows || []) {
      if (r.type === "interface") lines.push(`  iface ${r.name} (${r.if}) ${r.status}`);
      else lines.push(`  peer  ${r.name} ${r.endpoint || ""} ${r["peer-status"]}, handshake ${r["latest-handshake-age"] ?? "never"}s ago, rx=${r["transfer-rx"]} tx=${r["transfer-tx"]}`);
    }
    const subs = sysstat.metadata?.subsystems || [];
    const msgs = Object.values(sysstat).filter((v) => v && typeof v === "object" && v.status !== undefined && v.message && v.title);
    lines.push("", "System status messages:");
    lines.push(msgs.length ? msgs.map((m) => `  [${m.title}] ${m.message}`).join("\n") : "  (none)");
    if (subs.length) lines.push(`  pending subsystems: ${JSON.stringify(subs)}`);
    const errs = [fw, info, time, res, disk, svc, gw, wg, pf, sysstat].filter((x) => x.__error).map((x) => x.__error);
    if (errs.length) lines.push("", "Errors:", ...errs.map((e) => "  " + e));
    out(lines.join("\n"));
  },

  async system() {
    const [info, time, res, disk, swap, mbuf, cpu] = await Promise.all([
      get("diagnostics/system/system_information"), get("diagnostics/system/system_time"),
      get("diagnostics/system/system_resources"), get("diagnostics/system/system_disk"),
      get("diagnostics/system/system_swap"), get("diagnostics/system/system_mbuf"),
      get("diagnostics/cpu_usage/get_c_p_u_type"),
    ]);
    out({ info, time, cpu, resources: res, disk, swap, mbuf });
  },
  async top() {
    const a = await get("diagnostics/activity/get_activity");
    const rows = (a.details || []).slice(0, limit);
    out((a.headers || []).join("\n") + "\n\n" + table(rows, Object.keys(rows[0] || {})));
  },
  async services() {
    const s = await get("core/service/search");
    out(table(s.rows || [], ["name", "id", "running", "locked", "description"]));
  },
  async service() {
    need(2, "service <start|stop|restart> <name> [<id>] --yes");
    const [action, name, id] = args;
    if (!["start", "stop", "restart"].includes(action)) throw new Error("action must be start|stop|restart");
    confirm(`${action} service ${name}${id ? " (" + id + ")" : ""}`);
    out(await post(`core/service/${action}/${encodeURIComponent(name)}${id ? "/" + encodeURIComponent(id) : ""}`));
  },
  async gateways() { out(await get("routes/gateway/status")); },
  async interfaces() {
    const r = await get("interfaces/overview/interfaces_info");
    const rows = (r.rows || []).map((i) => ({
      id: i.identifier, device: i.device, descr: i.description, status: i.status, link: i.link_type,
      ipv4: (i.ipv4 || []).map((x) => x.ipaddr).join(","), ipv6: (i.ipv6 || []).map((x) => x.ipaddr).join(","),
      gw: (i.gateways || []).join(","), mtu: i.mtu, media: i.media,
    }));
    out(flags.json ? r : table(rows, ["id", "device", "descr", "status", "link", "ipv4", "ipv6", "gw", "mtu", "media"]));
  },
  async ifstats() {
    const s = await get("diagnostics/interface/get_interface_statistics");
    const rows = Object.values(s.statistics || {}).filter((x) => /Link/.test(x.network)).map((x) => ({
      name: x.name, mtu: x.mtu, ipkts: x["received-packets"], ierr: x["received-errors"], idrop: x["dropped-packets"],
      opkts: x["sent-packets"], oerr: x["send-errors"], coll: x.collisions, ibytes: x["received-bytes"], obytes: x["sent-bytes"],
    }));
    out(table(rows, ["name", "mtu", "ipkts", "ierr", "idrop", "opkts", "oerr", "coll", "ibytes", "obytes"]));
  },
  async traffic() { out(await get("diagnostics/traffic/interface")); },
  async arp() {
    const r = await get("diagnostics/interface/get_arp");
    out(table(r, ["ip", "mac", "intf_description", "hostname", "manufacturer", "expires"]));
  },
  async ndp() {
    const r = await get("diagnostics/interface/get_ndp");
    out(table(r, ["ip", "mac", "intf_description", "manufacturer"]));
  },
  async routes() {
    const r = await get("diagnostics/interface/get_routes");
    out(table(r, ["proto", "destination", "gateway", "flags", "netif", "intf_description", "mtu"]));
  },
  async leases() {
    const [dm, kea, isc] = await Promise.all([
      safe(post("dnsmasq/leases/search", { current: 1, rowCount: -1 })),
      safe(post("kea/leases4/search", { current: 1, rowCount: -1 })),
      safe(post("dhcpv4/leases/search_lease", { current: 1, rowCount: -1 })),
    ]);
    const rows = [];
    for (const r of dm.rows || []) rows.push({ src: "dnsmasq", ip: r.address, mac: r.hwaddr, host: r.hostname, iface: r.if_descr || r.if || "", expire: r.expire ? new Date(r.expire * 1000).toISOString() : "" });
    for (const r of kea.rows || []) rows.push({ src: "kea", ip: r.address, mac: r.hwaddr, host: r.hostname, iface: r.if_descr || "", expire: r.expire ? new Date(r.expire * 1000).toISOString() : "" });
    for (const r of isc.rows || []) rows.push({ src: "isc", ip: r.address, mac: r.mac, host: r.hostname, iface: r.if_descr || "", expire: r.ends || "" });
    out(table(rows, ["src", "ip", "mac", "host", "iface", "expire"]));
  },
  async "dns-stats"() { out(await get("unbound/diagnostics/stats")); },
  async dns() {
    need(1, "dns <hostname>");
    out(await post("diagnostics/dns_diagnostics/set", { dns: { settings: { hostname: args[0] } } }));
  },
  async rdns() {
    need(1, "rdns <ip>[,<ip>...]");
    out(await get(`diagnostics/dns/reverse_lookup?address=${encodeURIComponent(args[0])}`));
  },
  async ping() {
    // The ping job runs continuously; we let it run --seconds N, read the result, then remove it.
    need(1, "ping <host> [--seconds N] [--source ip] [--v6] [--size bytes]");
    const secs = Number(flags.seconds || 5);
    const settings = { hostname: args[0], fam: flags.v6 ? "ip6" : "ip" };
    if (flags.source) settings.source_address = flags.source;
    if (flags.size) settings.packetsize = String(flags.size);
    const r = await post("diagnostics/ping/set", { ping: { settings } });
    if (r.result !== "ok") return out(r);
    await post(`diagnostics/ping/start/${r.uuid}`);
    try {
      await new Promise((ok) => setTimeout(ok, secs * 1000 + 500));
      const jobs = await post("diagnostics/ping/search_jobs", { current: 1, rowCount: -1 });
      const job = (jobs.rows || []).filter((j) => j.hostname === args[0]).pop();
      out(job ? { host: job.hostname, sent: job.send, received: job.received, loss: job.loss, min: job.min, avg: job.avg, max: job.max, stddev: job["std-dev"], error: job.last_error } : jobs);
    } finally {
      await safe(post(`diagnostics/ping/remove/${r.uuid}`));
    }
  },
  async traceroute() {
    need(1, "traceroute <host> [--proto icmp|udp] [--v6]");
    const settings = { hostname: args[0], protocol: flags.proto || "icmp", ipproto: flags.v6 ? "inet6" : "inet" };
    out(await post("diagnostics/traceroute/set", { traceroute: { settings } }, { timeoutMs: 120000 }));
  },
  async wireguard() { out(await get("wireguard/service/show")); },
  async "pf-info"() { out(await get("diagnostics/firewall/pf_statistics/info")); },
  async states() {
    const r = await post("diagnostics/firewall/query_states", { current: 1, rowCount: limit, searchPhrase: args[0] || "" });
    const rows = (r.rows || []).map((s) => ({
      iface: s.iface, proto: s.proto, dir: s.direction, src: `${s.src_addr}:${s.src_port ?? ""}`, dst: `${s.dst_addr}:${s.dst_port ?? ""}`,
      nat: s.nat_addr ? `${s.nat_addr}:${s.nat_port}` : "", state: s.state, rule: s.descr, gw: s.gateway || "",
    }));
    out(flags.json ? r : `total ${r.total}\n` + table(rows, ["iface", "proto", "dir", "src", "dst", "nat", "state", "gw", "rule"]));
  },
  async pftop() {
    const r = await post("diagnostics/firewall/query_pf_top", { current: 1, rowCount: limit, searchPhrase: args[0] || "", sort: { bytes: "desc" } });
    out(`total ${r.total}\n` + table(r.rows || [], ["proto", "dir", "src_addr", "src_port", "dst_addr", "dst_port", "state", "age", "pkts", "bytes", "rule", "descr"]));
  },
  async rules() {
    const r = await get("diagnostics/firewall/list_rule_ids");
    const f = args[0]?.toLowerCase();
    out(table((r.items || []).filter((x) => !f || x.descr.toLowerCase().includes(f) || x.id.includes(f)), ["id", "descr"]));
  },
  async "mfw-rules"() { out(await post("firewall/filter/search_rule", { current: 1, rowCount: -1 })); },
  async aliases() {
    const r = await get("firewall/alias/search_item");
    out(table(r.rows || [], ["name", "type", "enabled", "content", "description"]));
  },
  async alias() {
    need(1, "alias <name>");
    out(await get(`firewall/alias_util/list/${encodeURIComponent(args[0])}`));
  },
  async fwlog() {
    // live filter log: newest first. Optional substring filter on ip/port/interface/action.
    const r = await get(`diagnostics/firewall/log?limit=${flags.scan || 2000}`);
    const f = args[0]?.toLowerCase();
    const rows = (Array.isArray(r) ? r : [])
      .filter((x) => !f || JSON.stringify(x).toLowerCase().includes(f))
      .filter((x) => !flags.action || x.action === flags.action)
      .slice(0, limit)
      .map((x) => ({ time: x.__timestamp__, act: x.action, dir: x.dir, iface: x.interface, proto: x.protoname, src: `${x.src}:${x.srcport ?? ""}`, dst: `${x.dst}:${x.dstport ?? ""}`, label: x.label }));
    out(table(rows, ["time", "act", "dir", "iface", "proto", "src", "dst", "label"]));
  },
  async log() {
    need(1, "log <name> [--module core] [--search text] [--severity x] [--limit N]");
    const mod = flags.module || "core";
    const body = { current: 1, rowCount: limit, searchPhrase: flags.search || "" };
    if (flags.severity) body.severity = flags.severity;
    const r = await post(`diagnostics/log/${mod}/${args[0]}`, body);
    out(`total ${r.total}\n` + (r.rows || []).map((x) => `${x.timestamp} ${x.severity ?? ""} ${x.process_name ?? ""}: ${x.line.trim()}`).join("\n"));
  },
  async firmware() { out(await get("core/firmware/status")); },
  async packages() {
    const r = await get("core/firmware/info");
    const f = args[0]?.toLowerCase();
    const rows = [...(r.plugin || []).filter((p) => p.installed === "1").map((p) => ({ ...p, kind: "plugin" })),
      ...(flags.all ? (r.package || []).map((p) => ({ ...p, kind: "pkg" })) : [])]
      .filter((p) => !f || p.name.toLowerCase().includes(f));
    out(table(rows, ["kind", "name", "version", "locked", "comment"]));
  },
  async "check-updates"() {
    // Triggers a remote update check (no install). Mildly state-changing but harmless.
    await post("core/firmware/check");
    for (let i = 0; i < 30; i++) {
      await new Promise((ok) => setTimeout(ok, 3000));
      const r = await get("core/firmware/upgradestatus");
      if (r.status === "done" || r.status === "error") break;
    }
    const s = await get("core/firmware/status");
    out({ status: s.status, status_msg: s.status_msg, updates: s.updates, download_size: s.download_size, needs_reboot: s.upgrade_needs_reboot, packages: (s.all_packages ? Object.keys(s.all_packages).length : undefined) });
  },
  async raw() {
    need(1, "raw <module/controller/command[?query]>");
    out(await get(args[0]));
  },
  async "raw-post"() {
    need(1, "raw-post <path> ['<json>'] [--yes]");
    confirm(`POST /api/${args[0]} ${args[1] || "{}"}`);
    out(await post(args[0], args[1] ? JSON.parse(args[1]) : {}));
  },
  async "raw-diag"() {
    // POST for read-only search/diagnostic endpoints (search_*, query_*, log). No --yes needed.
    need(1, "raw-diag <path> ['<json>']");
    if (!/(search|query|log\/|get|stats|status|list)/i.test(args[0])) throw new Error("raw-diag is for search/query/log/get/status endpoints; use raw-post --yes for anything else");
    out(await post(args[0], args[1] ? JSON.parse(args[1]) : {}));
  },
};

const HELP = `OPNsense helper (${cfg.baseUrl})

Health / overview
  overview                       one-shot health board
  system                         resources, disk, swap, mbuf, time, CPU
  top [--limit N]                process list (top)
  services                       all services + running state
  firmware | packages [filter] [--all] | check-updates

Network
  interfaces [--json]            interface overview with IPs/status
  ifstats                        packet/error/drop counters per NIC
  traffic                        raw traffic counters
  gateways                       gateway status (loss/latency)
  routes | arp | ndp | leases
  wireguard                      WG interfaces + peers, handshakes
  dns <hostname>                 DNS lookup from the router
  rdns <ip>                      reverse lookup
  dns-stats                      Unbound statistics
  ping <host> [--seconds N] [--source ip] [--v6] [--size bytes]
  traceroute <host> [--proto icmp|udp] [--v6]

Firewall
  rules [filter]                 rule ids + descriptions (match fwlog label)
  mfw-rules                      rules from the new (automation) filter API
  aliases | alias <name>         alias defs / current table contents
  states [filter] [--limit N]    pf state table
  pftop [filter] [--limit N]     top talkers by bytes
  pf-info                        pf counters
  fwlog [filter] [--action block|pass] [--limit N] [--scan N]

Logs
  log <name> [--module core] [--search txt] [--severity x] [--limit N]
      names: system, filter, gateways, resolver, dnsmasq, wireguard, audit,
             configd, boot, dhcpd, kea, lighttpd, ntpd, openvpn, ipsec, routing, pkg

Escape hatches
  raw <path>                     GET /api/<path>
  raw-diag <path> ['<json>']     POST to search/query/log endpoints (read-only)
  raw-post <path> ['<json>'] --yes

Mutating (needs --yes after user confirms)
  service <start|stop|restart> <name> [id] --yes
  raw-post ... --yes`;

if (!cmd || !commands[cmd]) {
  console.log(HELP);
  process.exit(cmd ? 1 : 0);
}
commands[cmd]().catch((e) => { console.error(e.message); process.exit(1); });
