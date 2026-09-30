#!/usr/bin/env node
// TrueNAS CLI helper. Reads ~/.claude/credentials/truenas (TRUENAS_BASE_URL,
// TRUENAS_API_KEY), env vars override. Uses the REST API v2.0 (/api/v2.0).
//
// Read-only commands run freely. Commands that change state (service
// start/stop/restart, snapshot create, scrub start, raw-post/put/delete)
// require --yes; without it they only print what they WOULD do.
//
// Output passes through a recursive redactor that masks passwords, secrets,
// keys and tokens. TrueNAS uses a self-signed cert, so TLS verification is off.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const origEmit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes("NODE_TLS_REJECT_UNAUTHORIZED") ? undefined : origEmit.call(process, w, ...a));

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "truenas");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const baseUrl = (pick("TRUENAS_BASE_URL") || "").replace(/\/+$/, "");
  const key = pick("TRUENAS_API_KEY");
  if (!baseUrl || !key) {
    console.error(`Could not load TrueNAS config: set TRUENAS_BASE_URL and TRUENAS_API_KEY in ${file}`);
    process.exit(2);
  }
  if (baseUrl.startsWith("http:")) {
    console.error("Refusing plain http: TrueNAS revokes API keys that are sent over an insecure connection. Use https.");
    process.exit(2);
  }
  return { baseUrl, auth: `Bearer ${key}` };
}

const cfg = loadConfig();

async function api(method, path, body, { timeoutMs = 60000 } = {}) {
  const url = `${cfg.baseUrl}/api/v2.0/${path.replace(/^\/+/, "")}`;
  const init = { method, headers: { authorization: cfg.auth, accept: "application/json" } };
  if (body !== undefined && method !== "GET") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)}`);
  return data;
}
const get = (p, o) => api("GET", p, undefined, o);
const qs = (o) => "?" + new URLSearchParams(o).toString();

// ---- redaction ----
const SECRET_KEY = /(priv(ate)?[-_]?key|secret|^pass$|passw(or)?d|passphrase|psk|apikey|api_key|token|authkey|encryption_key|hash)/i;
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
const arr = (x) => (Array.isArray(x) ? x : []);
const match = (o, f) => !f || JSON.stringify(o).toLowerCase().includes(f.toLowerCase());
const gib = (b) => (b == null ? "?" : (b / 1024 ** 3).toFixed(1) + "G");
const tib = (b) => (b == null ? "?" : (b / 1024 ** 4).toFixed(2) + "T");
const ago = (t) => { const s = t?.$date ? Math.round((Date.now() - t.$date) / 1000) : null; return s == null ? "?" : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 172800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };

// ---- commands ----
const commands = {
  async overview() {
    const [info, pools, alerts, svc, disks, jobs, upd] = await Promise.all([
      safe(get("system/info")), safe(get("pool")), safe(get("alert/list")),
      safe(get("service")), safe(get("disk")), safe(get("core/get_jobs")),
      safe(get("update/check_available", { timeoutMs: 20000 })),
    ]);
    const L = [];
    L.push(`Host: ${info.hostname ?? "?"}  |  ${info.version ?? "?"}`);
    L.push(`CPU: ${info.model ?? "?"} (${info.cores ?? "?"} cores)  |  RAM: ${gib(info.physmem)}  |  Load: ${arr(info.loadavg).map((x) => x.toFixed(2)).join(" ")}`);
    L.push(`Uptime: ${info.uptime ?? "?"}`);
    if (upd.status) L.push(`Updates: ${upd.status}`);
    L.push("", "Pools:");
    for (const p of arr(pools)) L.push(`  ${p.name.padEnd(16)} ${String(p.status).padEnd(9)} healthy=${p.healthy}  ${gib(p.allocated)} used / ${gib(p.size)}  frag=${p.fragmentation}%  scan=${p.scan?.function ?? "-"} ${p.scan?.state ?? ""}`);
    L.push("", "Disks:  " + `${arr(disks).length} total`);
    L.push("", "Services not running (autostart on):");
    const down = arr(svc).filter((s) => s.enable && s.state !== "RUNNING");
    L.push(down.length ? down.map((s) => `  ${s.service} (${s.state})`).join("\n") : "  (none)");
    L.push("", "Active alerts:");
    const al = arr(alerts).filter((a) => !a.dismissed);
    L.push(al.length ? al.map((a) => `  [${a.level}] ${a.formatted ?? a.klass}`).join("\n") : "  (none)");
    console.log(L.join("\n"));
  },
  async system() { out(await get("system/info")); },
  async version() { out(await get("system/version")); },
  async pools() {
    const p = arr(await get("pool"));
    console.log(table(p.map((x) => ({ name: x.name, status: x.status, healthy: x.healthy, used: gib(x.allocated), size: gib(x.size), free: gib(x.free), frag: x.fragmentation + "%", scan: `${x.scan?.function ?? "-"} ${x.scan?.state ?? ""}` })), ["name", "status", "healthy", "used", "size", "free", "frag", "scan"]));
  },
  async pool() { need(1, "pool <name>  (full topology + errors)"); out(arr(await get("pool?" + new URLSearchParams({ name: args[0] }))) [0] ?? "not found"); },
  async datasets() {
    const d = arr(await get("pool/dataset"));
    const f = args[0];
    const rows = d.filter((x) => match(x.name, f)).map((x) => ({ name: x.name, type: x.type, used: gib(x.used?.parsed), avail: gib(x.available?.parsed), comp: x.compression?.value, ratio: x.compressratio?.value, quota: x.quota?.value ?? "", enc: x.encrypted ? "yes" : "" }));
    console.log(table(rows.slice(0, flags.all ? 9999 : Math.max(limit, 200)), ["name", "type", "used", "avail", "comp", "ratio", "quota", "enc"]));
  },
  async dataset() { need(1, "dataset <id>"); out(await get(`pool/dataset/id/${encodeURIComponent(args[0])}`)); },
  async disks() {
    const d = arr(await get("disk"));
    console.log(table(d.map((x) => ({ name: x.name, model: x.model, serial: x.serial, size: tib(x.size), type: x.type, pool: x.pool ?? "", rpm: x.rotationrate ?? "" })), ["name", "model", "serial", "size", "type", "pool", "rpm"]));
  },
  async temps() { out(await api("POST", "disk/temperatures", {})); },
  async alerts() {
    const a = arr(await get("alert/list"));
    const rows = a.filter((x) => flags.all || !x.dismissed).map((x) => ({ level: x.level, class: x.klass, when: ago(x.datetime), dismissed: x.dismissed ? "yes" : "", msg: (x.formatted ?? "").replace(/\s+/g, " ").slice(0, 200) }));
    console.log(rows.length ? rows.map((r) => `[${r.level}] ${r.class} (${r.when})${r.dismissed ? " [dismissed]" : ""}\n    ${r.msg}`).join("\n") : "(no active alerts)");
  },
  async services() {
    const s = arr(await get("service"));
    console.log(table(s.filter((x) => match(x.service, args[0])).map((x) => ({ service: x.service, state: x.state, autostart: x.enable ? "yes" : "no" })), ["service", "state", "autostart"]));
  },
  async smb() {
    const s = arr(await get("sharing/smb"));
    console.log(table(s.filter((x) => match(x, args[0])).map((x) => ({ id: x.id, name: x.name, path: x.path, enabled: x.enabled, ro: x.ro, purpose: x.purpose ?? "", guest: x.guestok ?? "" })), ["id", "name", "path", "enabled", "ro", "purpose", "guest"]));
  },
  async nfs() {
    const s = arr(await get("sharing/nfs"));
    console.log(table(s.filter((x) => match(x, args[0])).map((x) => ({ id: x.id, path: x.path, enabled: x.enabled, ro: x.ro, hosts: arr(x.hosts).join(","), networks: arr(x.networks).join(",") })), ["id", "path", "enabled", "ro", "hosts", "networks"]));
  },
  async snapshots() {
    const f = args[0];
    const s = arr(await get("pool/snapshot"));
    const rows = s.filter((x) => match(x.name, f)).sort((a, b) => (a.properties?.creation?.parsed?.$date ?? 0) - (b.properties?.creation?.parsed?.$date ?? 0)).map((x) => ({ name: x.name, created: ago(x.properties?.creation?.parsed), used: gib(x.properties?.used?.parsed) }));
    console.log(table(rows.slice(-limit), ["name", "created", "used"]));
    if (rows.length > limit) console.log(`(${rows.length} total, showing last ${limit}; use --limit N or a filter)`);
  },
  async "snapshot-tasks"() { out(await get("pool/snapshottask")); },
  async replication() {
    const r = arr(await get("replication"));
    console.log(table(r.map((x) => ({ id: x.id, name: x.name, dir: x.direction, transport: x.transport, src: arr(x.source_datasets).join(","), dst: x.target_dataset, enabled: x.enabled, state: x.state?.state ?? "" })), ["id", "name", "dir", "transport", "src", "dst", "enabled", "state"]));
  },
  async cloudsync() {
    const r = arr(await get("cloudsync"));
    console.log(table(r.map((x) => ({ id: x.id, desc: x.description, dir: x.direction, path: x.path, enabled: x.enabled, state: x.job?.state ?? "", finished: x.job?.time_finished ? ago(x.job.time_finished) : "" })), ["id", "desc", "dir", "path", "enabled", "state", "finished"]));
  },
  async scrubs() { out(await get("pool/scrub")); },
  async cron() { out(await get("cronjob")); },
  async apps() {
    const a = arr(await get("app"));
    console.log(table(a.filter((x) => match(x.name, args[0])).map((x) => ({ name: x.name, state: x.state, version: x.human_version ?? x.version, update: x.upgrade_available ? "yes" : "" })), ["name", "state", "version", "update"]));
  },
  async app() { need(1, "app <name>"); out(await get(`app/id/${encodeURIComponent(args[0])}`)); },
  async vms() {
    const v = arr(await get("vm"));
    console.log(table(v.map((x) => ({ id: x.id, name: x.name, state: x.status?.state, vcpus: x.vcpus, mem: x.memory + "M", autostart: x.autostart })), ["id", "name", "state", "vcpus", "mem", "autostart"]));
  },
  async network() {
    const [ifs, gen] = await Promise.all([safe(get("interface")), safe(get("network/configuration"))]);
    console.log(table(arr(ifs).map((x) => ({ name: x.name, type: x.type, link: x.state?.link_state, ips: arr(x.state?.aliases).filter((a) => a.type !== "LINK").map((a) => `${a.address}/${a.netmask}`).join(" "), mtu: x.state?.mtu })), ["name", "type", "link", "ips", "mtu"]));
    if (!gen.__error) out({ hostname: gen.hostname, domain: gen.domain, nameservers: [gen.nameserver1, gen.nameserver2, gen.nameserver3].filter(Boolean), ipv4gateway: gen.ipv4gateway });
  },
  async users() {
    const u = arr(await get("user"));
    console.log(table(u.filter((x) => flags.all || !x.builtin).map((x) => ({ id: x.id, user: x.username, uid: x.uid, home: x.home, shell: x.shell, smb: x.smb, locked: x.locked })), ["id", "user", "uid", "home", "shell", "smb", "locked"]));
  },
  async groups() {
    const g = arr(await get("group"));
    console.log(table(g.filter((x) => flags.all || !x.builtin).map((x) => ({ id: x.id, name: x.name, gid: x.gid, smb: x.smb })), ["id", "name", "gid", "smb"]));
  },
  async jobs() {
    const j = arr(await get("core/get_jobs"));
    const rows = j.filter((x) => flags.all || x.state === "RUNNING" || x.state === "WAITING" || x.state === "FAILED").slice(-limit).map((x) => ({ id: x.id, method: x.method, state: x.state, pct: x.progress?.percent ?? "", desc: x.progress?.description ?? "", err: (x.error ?? "").slice(0, 80) }));
    console.log(table(rows, ["id", "method", "state", "pct", "desc", "err"]));
  },
  async updates() { out(await get("update/check_available", { timeoutMs: 60000 })); },
  async audit() { out(await api("POST", "audit/query", { "query-filters": [], "query-options": { limit, order_by: ["-message_timestamp"] } })); },
  async ups() { out(await get("ups")); },
  async netdata() { need(1, "netdata <graph>  e.g. cpu, memory, load, arcsize, disktemp"); out(await api("POST", "reporting/netdata_get_data", [{ name: args[0] }, { start: "now-15m", end: "now" }])); },

  // escape hatches
  async raw() { need(1, "raw <path>"); out(await get(args[0])); },

  // mutating
  async service() {
    need(2, "service <start|stop|restart> <name> --yes");
    const [action, name] = args;
    if (!["start", "stop", "restart"].includes(action)) { console.error("action must be start|stop|restart"); process.exit(1); }
    confirm(`${action} service ${name}`);
    out(await api("POST", `service/${action}`, name));
  },
  async "snapshot-create"() {
    need(2, "snapshot-create <dataset> <name> [--recursive] --yes");
    confirm(`create snapshot ${args[0]}@${args[1]}${flags.recursive ? " (recursive)" : ""}`);
    out(await api("POST", "pool/snapshot", { dataset: args[0], name: args[1], recursive: !!flags.recursive }));
  },
  async "scrub-start"() {
    need(1, "scrub-start <pool> --yes");
    confirm(`start scrub on pool ${args[0]}`);
    out(await api("POST", "pool/scrub/run", [args[0], 35]));
  },
  async "alert-dismiss"() {
    need(1, "alert-dismiss <uuid> --yes");
    confirm(`dismiss alert ${args[0]}`);
    out(await api("POST", "alert/dismiss", args[0]));
  },
  async "raw-post"() { need(1, "raw-post <path> ['<json>'] --yes"); confirm(`POST ${args[0]} ${args[1] ?? ""}`); out(await api("POST", args[0], args[1] ? JSON.parse(args[1]) : undefined)); },
  async "raw-put"() { need(2, "raw-put <path> '<json>' --yes"); confirm(`PUT ${args[0]} ${args[1]}`); out(await api("PUT", args[0], JSON.parse(args[1]))); },
  async "raw-delete"() { need(1, "raw-delete <path> ['<json>'] --yes"); confirm(`DELETE ${args[0]} ${args[1] ?? ""}`); out(await api("DELETE", args[0], args[1] ? JSON.parse(args[1]) : undefined)); },
};

const HELP = `truenas.mjs: TrueNAS helper (REST API v2.0). Writes need --yes after the user confirms.

Start here
  overview                       version, load, pools, services down, alerts, updates

System
  system | version | updates | network | ups
  alerts [--all]                 active alerts (dismissed too with --all)
  services [filter]              service states
  jobs [--all] [--limit N]       running/waiting/failed middleware jobs
  audit [--limit N]              audit log
  netdata <graph>                last 15m of a reporting graph (cpu, memory, load, arcsize, ...)

Storage
  pools | pool <name>            summary / full topology + error counts
  datasets [filter] [--all]      dataset usage table
  dataset <id>                   full properties of one dataset
  disks | temps                 disks and temperatures
  scrubs                         scrub schedules
  snapshots [filter] [--limit N] snapshot list (last N)
  snapshot-tasks                 periodic snapshot tasks
  replication | cloudsync | cron backup/replication/cron tasks

Sharing / access
  smb [filter] | nfs [filter]
  users [--all] | groups [--all]

Apps / VMs
  apps [filter] | app <name> | vms

Escape hatches
  raw <path>                     GET /api/v2.0/<path>
  raw-post|raw-put|raw-delete <path> ['<json>'] --yes

Mutating (needs --yes)
  service <start|stop|restart> <name>
  snapshot-create <dataset> <name> [--recursive]
  scrub-start <pool>
  alert-dismiss <uuid>`;

if (!cmd || !commands[cmd]) {
  console.log(HELP);
  process.exit(cmd ? 1 : 0);
}
commands[cmd]().catch((e) => { console.error(e.message); process.exit(1); });
