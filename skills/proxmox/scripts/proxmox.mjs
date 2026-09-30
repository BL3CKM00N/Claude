#!/usr/bin/env node
// Proxmox VE CLI helper. Reads ~/.claude/credentials/proxmox
// (PROXMOX_BASE_URL, PROXMOX_TOKEN_ID, PROXMOX_TOKEN_SECRET), env vars override.
//
// Read-only commands run freely. Commands that change state (power actions,
// snapshots, config changes, backups, raw-post/put) require --yes; without it
// they only print what they WOULD do. Mutating commands wait for the resulting
// task to finish (--no-wait to skip) and print its exit status.
//
// Guests can be referenced by VMID or by name; node and type (qemu/lxc) are
// resolved automatically via /cluster/resources.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "proxmox");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const baseUrl = (pick("PROXMOX_BASE_URL") || "").replace(/\/+$/, "");
  const id = pick("PROXMOX_TOKEN_ID");
  const secret = pick("PROXMOX_TOKEN_SECRET");
  if (!baseUrl || !id || !secret) {
    console.error(`Could not load Proxmox config: set PROXMOX_BASE_URL, PROXMOX_TOKEN_ID, PROXMOX_TOKEN_SECRET in ${file}`);
    process.exit(2);
  }
  return { baseUrl, auth: `PVEAPIToken=${id}=${secret}` };
}

const cfg = loadConfig();

async function api(method, path, body, { timeoutMs = 60000 } = {}) {
  const url = `${cfg.baseUrl}/api2/json/${path.replace(/^\/+/, "")}`;
  const init = { method, headers: { authorization: cfg.auth, accept: "application/json" } };
  if (body && method !== "GET") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const msg = typeof data === "string" ? data : JSON.stringify(data.errors || data.message || data);
    throw new Error(`${method} ${path}: HTTP ${res.status} ${res.statusText} ${msg.slice(0, 400)}`);
  }
  return data?.data !== undefined ? data.data : data;
}
const get = (p, o) => api("GET", p, undefined, o);

// ---- redaction ----
const SECRET_KEY = /(priv(ate)?[-_]?key|privkey|secret|passw(or)?d|cipassword|psk|token|apikey|api_key)/i;
function redact(v, k = "") {
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") {
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = redact(vv, kk);
    return o;
  }
  if (SECRET_KEY.test(k) && v !== "" && v != null && typeof v !== "boolean") return "***";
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
    const eq = a.indexOf("=");
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[a.slice(2)] = argv[++i];
    else flags[a.slice(2)] = true;
  } else pos.push(a);
}
const [cmd, ...args] = pos;
const need = (n, usage) => { if (args.length < n) throw new Error(`usage: ${usage}`); };

// ---- formatting ----
const gb = (b) => (b == null ? "-" : `${(b / 1024 ** 3).toFixed(1)}G`);
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : "-");
const dur = (s) => {
  if (!s) return "-";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d${h}h` : h ? `${h}h${m}m` : `${m}m`;
};
const ts = (t) => (t ? new Date(t * 1000).toISOString().replace("T", " ").slice(0, 19) : "-");
function table(rows, cols) {
  if (!rows.length) return "(none)";
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (r) => cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  ").trimEnd();
  return [line(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()]))), ...rows.map(line)].join("\n");
}

// ---- helpers ----
async function resources(type) {
  return get(`cluster/resources${type ? `?type=${type}` : ""}`);
}
async function firstNode() {
  if (flags.node) return flags.node;
  const nodes = await get("nodes");
  if (!nodes.length) throw new Error("no nodes visible (token lacks permissions? see SKILL.md)");
  return nodes[0].node;
}
async function guest(ref) {
  const vms = await resources("vm");
  const g = vms.find((v) => String(v.vmid) === String(ref)) || vms.find((v) => v.name === ref);
  if (!g) {
    const hint = vms.length ? `known: ${vms.map((v) => `${v.vmid}(${v.name})`).join(", ")}` : "no guests visible (token lacks VM.Audit? see SKILL.md)";
    throw new Error(`guest '${ref}' not found; ${hint}`);
  }
  return { ...g, base: `nodes/${g.node}/${g.type}/${g.vmid}` };
}
function confirm(desc) {
  if (!flags.yes) {
    console.error(`[dry-run] would: ${desc}\nRe-run with --yes after the user confirms.`);
    process.exit(3);
  }
}
async function waitTask(node, upid) {
  if (typeof upid !== "string" || !upid.startsWith("UPID:")) return out(upid ?? "ok");
  if (flags["no-wait"]) return out(`started ${upid}`);
  const limit = Date.now() + Number(flags.timeout || 600) * 1000;
  const enc = encodeURIComponent(upid);
  while (Date.now() < limit) {
    const st = await get(`nodes/${node}/tasks/${enc}/status`);
    if (st.status === "stopped") {
      const log = await get(`nodes/${node}/tasks/${enc}/log?limit=50`);
      const tail = log.map((l) => l.t).filter(Boolean).slice(-15).join("\n");
      console.log(`${tail ? tail + "\n" : ""}task ${st.type} ${st.id ?? ""}: ${st.exitstatus}`);
      if (st.exitstatus !== "OK") process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`still running after timeout: ${upid} (check with: task ${upid})`);
}
async function mutate(method, node, path, body, desc) {
  confirm(desc);
  const r = await api(method, path, body, { timeoutMs: 120000 });
  await waitTask(node, r);
}
// "k=v" pairs -> object
function kv(list) {
  const o = {};
  for (const p of list) {
    const i = p.indexOf("=");
    if (i < 1) throw new Error(`expected key=value, got '${p}'`);
    o[p.slice(0, i)] = p.slice(i + 1);
  }
  return o;
}

// ---- commands ----
const commands = {
  async overview() {
    const node = await firstNode();
    const [st, ver, vms, stores] = await Promise.all([
      get(`nodes/${node}/status`), get("version"), resources("vm"), resources("storage"),
    ]);
    console.log(`node ${node}  PVE ${ver.version}  kernel ${st.kversion?.split(" ")[2] ?? "?"}  up ${dur(st.uptime)}`);
    console.log(`cpu ${(st.cpu * 100).toFixed(1)}% of ${st.cpuinfo?.cpus} cores  load ${st.loadavg?.join(" ")}  mem ${gb(st.memory?.used)}/${gb(st.memory?.total)} (${pct(st.memory?.used, st.memory?.total)})  swap ${gb(st.swap?.used)}/${gb(st.swap?.total)}  rootfs ${gb(st.rootfs?.used)}/${gb(st.rootfs?.total)}`);
    console.log("\nGuests");
    console.log(guestTable(vms));
    console.log("\nStorage");
    console.log(storageTable(stores));
    const tasks = await get(`nodes/${node}/tasks?limit=50&errors=1`).catch(() => []);
    const recent = tasks.filter((t) => t.starttime > Date.now() / 1000 - 86400);
    if (recent.length) {
      console.log("\nFailed tasks (24h)");
      console.log(table(recent.map((t) => ({ start: ts(t.starttime), type: t.type, id: t.id, status: t.status })), ["start", "type", "id", "status"]));
    }
  },
  async list() {
    console.log(guestTable(await resources("vm")));
  },
  async status() {
    need(1, "status <vmid|name>");
    const g = await guest(args[0]);
    const st = await get(`${g.base}/status/current`);
    out(st);
  },
  async config() {
    need(1, "config <vmid|name> [--pending]");
    const g = await guest(args[0]);
    if (flags.pending) return out(await get(`${g.base}/pending`));
    const c = await get(`${g.base}/config`);
    for (const [k, v] of Object.entries(redact(c)).sort()) console.log(`${k}: ${v}`);
  },
  async agent() {
    need(2, "agent <vmid> <info|network|osinfo|fsinfo|hostname|users|time|ping>");
    const g = await guest(args[0]);
    if (g.type !== "qemu") throw new Error("guest agent is QEMU only");
    const map = { info: "info", network: "network-get-interfaces", osinfo: "get-osinfo", fsinfo: "get-fsinfo", hostname: "get-host-name", users: "get-users", time: "get-time", ping: "ping" };
    const ep = map[args[1]];
    if (!ep) throw new Error(`unknown agent query; one of: ${Object.keys(map).join(" ")}`);
    const r = ep === "ping" ? await api("POST", `${g.base}/agent/ping`) : await get(`${g.base}/agent/${ep}`);
    if (ep === "network-get-interfaces") {
      const rows = (r.result || []).map((i) => ({ iface: i.name, mac: i["hardware-address"], ips: (i["ip-addresses"] || []).map((a) => `${a["ip-address"]}/${a.prefix}`).join(" ") }));
      return console.log(table(rows, ["iface", "mac", "ips"]));
    }
    out(r?.result ?? r ?? "ok");
  },
  async interfaces() {
    need(1, "interfaces <vmid|name>   (LXC only; QEMU: use agent <vmid> network)");
    const g = await guest(args[0]);
    if (g.type !== "lxc") throw new Error("interfaces is LXC only; for VMs use: agent <vmid> network");
    out(await get(`${g.base}/interfaces`));
  },
  async rrd() {
    need(1, "rrd <vmid|name|node> [--timeframe hour|day|week|month|year]");
    const tf = flags.timeframe || "hour";
    let path;
    if (/^\d+$/.test(args[0]) || args[0] !== (await firstNode())) {
      const g = await guest(args[0]);
      path = `${g.base}/rrddata?timeframe=${tf}`;
    } else path = `nodes/${args[0]}/rrddata?timeframe=${tf}`;
    const data = await get(path);
    const rows = data.filter((d) => d.cpu != null).map((d) => ({
      time: ts(d.time), cpu: `${(d.cpu * 100).toFixed(1)}%`, mem: gb(d.mem ?? d.memused), netin: d.netin != null ? `${(d.netin / 1024).toFixed(0)}K/s` : "", netout: d.netout != null ? `${(d.netout / 1024).toFixed(0)}K/s` : "",
      diskr: d.diskread != null ? `${(d.diskread / 1024).toFixed(0)}K/s` : "", diskw: d.diskwrite != null ? `${(d.diskwrite / 1024).toFixed(0)}K/s` : "",
    }));
    console.log(table(rows.slice(-Number(flags.limit || 20)), ["time", "cpu", "mem", "netin", "netout", "diskr", "diskw"]));
  },
  async node() {
    const node = await firstNode();
    out(await get(`nodes/${node}/status`));
  },
  async storage() {
    if (args[0]) {
      const node = await firstNode();
      const items = await get(`nodes/${node}/storage/${args[0]}/content${flags.content ? `?content=${flags.content}` : ""}`);
      return console.log(table(items.map((i) => ({ volid: i.volid, content: i.content, vmid: i.vmid ?? "", size: gb(i.size), created: ts(i.ctime), notes: (i.notes || "").split("\n")[0] })), ["volid", "content", "vmid", "size", "created", "notes"]));
    }
    console.log(storageTable(await resources("storage")));
  },
  async disks() {
    const node = await firstNode();
    const d = await get(`nodes/${node}/disks/list?include-partitions=0`);
    console.log(table(d.map((x) => ({ dev: x.devpath, model: x.model, size: gb(x.size), type: x.type, health: x.health, wearout: x.wearout, used: x.used })), ["dev", "model", "size", "type", "health", "wearout", "used"]));
    const zfs = await get(`nodes/${node}/disks/zfs`).catch(() => []);
    if (zfs.length) { console.log("\nZFS pools"); console.log(table(zfs.map((z) => ({ name: z.name, size: gb(z.size), alloc: gb(z.alloc), free: gb(z.free), frag: `${z.frag}%`, health: z.health })), ["name", "size", "alloc", "free", "frag", "health"])); }
  },
  async smart() {
    need(1, "smart </dev/sdX>");
    const node = await firstNode();
    out(await get(`nodes/${node}/disks/smart?disk=${encodeURIComponent(args[0])}`));
  },
  async network() {
    const node = await firstNode();
    const n = await get(`nodes/${node}/network`);
    console.log(table(n.map((i) => ({ iface: i.iface, type: i.type, active: i.active ? "yes" : "no", cidr: i.cidr || i.address || "", gateway: i.gateway || "", ports: i.bridge_ports || i.slaves || "", comments: (i.comments || "").trim() })), ["iface", "type", "active", "cidr", "gateway", "ports", "comments"]));
  },
  async tasks() {
    const node = await firstNode();
    const q = new URLSearchParams({ limit: flags.limit || "30" });
    if (flags.vmid || args[0]) q.set("vmid", flags.vmid || args[0]);
    if (flags.errors) q.set("errors", "1");
    const t = await get(`nodes/${node}/tasks?${q}`);
    console.log(table(t.map((x) => ({ start: ts(x.starttime), end: ts(x.endtime), type: x.type, id: x.id, user: x.user, status: x.status ?? "running", upid: x.upid })), ["start", "end", "type", "id", "user", "status", "upid"]));
  },
  async task() {
    need(1, "task <upid>");
    const node = args[0].split(":")[1];
    const enc = encodeURIComponent(args[0]);
    const st = await get(`nodes/${node}/tasks/${enc}/status`);
    const log = await get(`nodes/${node}/tasks/${enc}/log?limit=${flags.limit || 500}`);
    console.log(log.map((l) => l.t).join("\n"));
    console.log(`\nstatus: ${st.status} ${st.exitstatus ?? ""}`);
  },
  async syslog() {
    const node = await firstNode();
    const q = new URLSearchParams({ limit: flags.limit || "100" });
    if (flags.since) q.set("since", flags.since);
    if (flags.service) q.set("service", flags.service);
    let lines = (await get(`nodes/${node}/syslog?${q}`)).map((l) => l.t);
    if (args[0]) lines = lines.filter((l) => l.toLowerCase().includes(args[0].toLowerCase()));
    console.log(lines.join("\n"));
  },
  async journal() {
    const node = await firstNode();
    const q = new URLSearchParams({ lastentries: flags.limit || "100" });
    let lines = await get(`nodes/${node}/journal?${q}`);
    if (args[0]) lines = lines.filter((l) => l.toLowerCase().includes(args[0].toLowerCase()));
    console.log(lines.join("\n"));
  },
  async services() {
    const node = await firstNode();
    const s = await get(`nodes/${node}/services`);
    console.log(table(s.map((x) => ({ name: x.name, state: x.state, unit: x["unit-state"], desc: x.desc })), ["name", "state", "unit", "desc"]));
  },
  async updates() {
    const node = await firstNode();
    const u = await get(`nodes/${node}/apt/update`);
    console.log(u.length ? table(u.map((p) => ({ package: p.Package, old: p.OldVersion, new: p.Version })), ["package", "old", "new"]) : "no pending updates (list is as fresh as the last apt refresh)");
  },
  async snapshots() {
    need(1, "snapshots <vmid|name>");
    const g = await guest(args[0]);
    const s = await get(`${g.base}/snapshot`);
    console.log(table(s.map((x) => ({ name: x.name, parent: x.parent ?? "", time: ts(x.snaptime), vmstate: x.vmstate ? "yes" : "", description: (x.description || "").split("\n")[0] })), ["name", "parent", "time", "vmstate", "description"]));
  },
  async backups() {
    const node = await firstNode();
    const stores = (await get(`nodes/${node}/storage?content=backup`)).map((s) => s.storage);
    const rows = [];
    for (const s of stores) {
      const items = await get(`nodes/${node}/storage/${s}/content?content=backup${args[0] ? `&vmid=${(await guest(args[0])).vmid}` : ""}`).catch(() => []);
      for (const i of items) rows.push({ storage: s, vmid: i.vmid, created: ts(i.ctime), size: gb(i.size), protected: i.protected ? "yes" : "", volid: i.volid, notes: (i.notes || "").split("\n")[0] });
    }
    rows.sort((a, b) => (a.created < b.created ? 1 : -1));
    console.log(table(rows, ["storage", "vmid", "created", "size", "protected", "volid", "notes"]));
  },
  async "backup-jobs"() {
    const jobs = await get("cluster/backup");
    out(jobs);
  },
  async "backup-status"() {
    out(await get("cluster/backup-info/not-backed-up"));
  },
  async raw() {
    need(1, "raw <path>");
    out(await get(args[0]));
  },

  // ---- mutating ----
  async power() {
    need(2, "power <start|stop|shutdown|reboot|reset|suspend|resume> <vmid|name> --yes");
    const [action, ref] = args;
    const valid = ["start", "stop", "shutdown", "reboot", "reset", "suspend", "resume"];
    if (!valid.includes(action)) throw new Error(`action must be one of: ${valid.join(" ")}`);
    const g = await guest(ref);
    if (action === "reset" && g.type === "lxc") throw new Error("reset is QEMU only; use reboot or stop+start");
    const body = {};
    if (action === "shutdown" && flags.timeout) body.timeout = Number(flags.timeout);
    if (action === "shutdown" && flags["force-stop"]) body.forceStop = 1;
    await mutate("POST", g.node, `${g.base}/status/${action}`, body, `${action} ${g.type} ${g.vmid} (${g.name}) on ${g.node}`);
  },
  async snapshot() {
    need(2, "snapshot <vmid|name> <snapname> [--description txt] [--vmstate] --yes");
    const g = await guest(args[0]);
    const body = { snapname: args[1] };
    if (flags.description) body.description = flags.description;
    if (flags.vmstate && g.type === "qemu") body.vmstate = 1;
    await mutate("POST", g.node, `${g.base}/snapshot`, body, `create snapshot '${args[1]}' of ${g.vmid} (${g.name})`);
  },
  async rollback() {
    need(2, "rollback <vmid|name> <snapname> [--start] --yes");
    const g = await guest(args[0]);
    const body = flags.start ? { start: 1 } : {};
    await mutate("POST", g.node, `${g.base}/snapshot/${encodeURIComponent(args[1])}/rollback`, body, `ROLLBACK ${g.vmid} (${g.name}) to '${args[1]}' (discards all changes since that snapshot)`);
  },
  async backup() {
    need(1, "backup <vmid|name> [--storage id] [--mode snapshot|suspend|stop] [--compress zstd] [--notes txt] [--protected] --yes");
    const g = await guest(args[0]);
    const body = { vmid: String(g.vmid), mode: flags.mode || "snapshot", compress: flags.compress || "zstd" };
    if (flags.storage) body.storage = flags.storage;
    if (flags.notes) body["notes-template"] = flags.notes;
    if (flags.protected) body.protected = 1;
    await mutate("POST", g.node, `nodes/${g.node}/vzdump`, body, `vzdump ${g.vmid} (${g.name}) mode=${body.mode}${body.storage ? ` to ${body.storage}` : ""}`);
  },
  async set() {
    need(2, "set <vmid|name> key=value [key=value ...] --yes   (e.g. memory=4096 cores=2 onboot=1)");
    const g = await guest(args[0]);
    const body = kv(args.slice(1));
    const cur = await get(`${g.base}/config`);
    const diff = Object.entries(body).map(([k, v]) => `  ${k}: ${cur[k] ?? "(unset)"} -> ${v}`).join("\n");
    const method = g.type === "qemu" ? "POST" : "PUT";
    confirm(`change config of ${g.vmid} (${g.name}):\n${diff}`);
    const r = await api(method, `${g.base}/config`, body);
    await waitTask(g.node, r);
    const pend = await get(`${g.base}/pending`).catch(() => []);
    const p = pend.filter((x) => x.pending !== undefined).map((x) => x.key);
    if (p.length) console.log(`pending until guest restart: ${p.join(", ")}`);
  },
  async resize() {
    need(3, "resize <vmid|name> <disk e.g. scsi0|rootfs> <size e.g. +10G> --yes");
    const g = await guest(args[0]);
    if (!args[2].startsWith("+")) throw new Error("use a relative size like +10G (shrinking is not supported)");
    await mutate("PUT", g.node, `${g.base}/resize`, { disk: args[1], size: args[2] }, `grow ${args[1]} of ${g.vmid} (${g.name}) by ${args[2].slice(1)}`);
  },
  async "raw-post"() {
    need(1, "raw-post <path> ['<json>'] --yes");
    const body = args[1] ? JSON.parse(args[1]) : {};
    const node = args[0].match(/^nodes\/([^/]+)/)?.[1];
    await mutate("POST", node, args[0], body, `POST ${args[0]} ${JSON.stringify(body)}`);
  },
  async "raw-put"() {
    need(1, "raw-put <path> ['<json>'] --yes");
    const body = args[1] ? JSON.parse(args[1]) : {};
    const node = args[0].match(/^nodes\/([^/]+)/)?.[1];
    await mutate("PUT", node, args[0], body, `PUT ${args[0]} ${JSON.stringify(body)}`);
  },
};

function guestTable(vms) {
  const rows = vms.sort((a, b) => a.vmid - b.vmid).map((v) => ({
    vmid: v.vmid, name: v.name, type: v.type, status: v.status + (v.lock ? ` (lock:${v.lock})` : ""), cpu: v.status === "running" ? `${(v.cpu * 100).toFixed(1)}% /${v.maxcpu}` : `/${v.maxcpu}`,
    mem: `${gb(v.mem)}/${gb(v.maxmem)}`, disk: v.type === "lxc" ? `${gb(v.disk)}/${gb(v.maxdisk)}` : gb(v.maxdisk), uptime: dur(v.uptime), tags: v.tags || "",
  }));
  return table(rows, ["vmid", "name", "type", "status", "cpu", "mem", "disk", "uptime", "tags"]);
}
function storageTable(s) {
  return table(s.map((x) => ({ storage: x.storage, type: x.plugintype, status: x.status, used: gb(x.disk), total: gb(x.maxdisk), pct: pct(x.disk, x.maxdisk), content: x.content, shared: x.shared ? "yes" : "" })), ["storage", "type", "status", "used", "total", "pct", "content", "shared"]);
}

const HELP = `Proxmox helper: node ${cfg.baseUrl}

Read-only
  overview                              node health, all guests, storage, failed tasks (24h)
  list                                  guests (VMs + containers)
  status <vmid|name>                    live status of one guest
  config <vmid|name> [--pending]        guest config
  agent <vmid> <info|network|osinfo|fsinfo|hostname|users|time|ping>   QEMU guest agent queries
  interfaces <vmid|name>                LXC container IPs
  rrd <vmid|name|node> [--timeframe hour|day|week|month|year] [--limit N]   usage history
  node                                  raw node status
  storage [id] [--content backup|iso|images|vztmpl|rootdir]   storage usage / contents
  disks | smart <dev>                   physical disks, ZFS pools, SMART
  network                               host network interfaces / bridges
  services                              PVE host services
  updates                               pending apt updates on the host
  tasks [vmid] [--errors] [--limit N]   task history
  task <upid>                           task log + status
  syslog [filter] [--limit N] [--since 'YYYY-MM-DD HH:MM'] [--service name]
  journal [filter] [--limit N]
  snapshots <vmid|name>
  backups [vmid|name]                   vzdump files on all backup storages
  backup-jobs | backup-status           scheduled jobs / guests not covered by a job
  raw <path>                            any GET /api2/json/<path>

Mutating (needs --yes after user confirms; waits for the task, --no-wait to skip)
  power <start|stop|shutdown|reboot|reset|suspend|resume> <vmid|name> [--timeout s] [--force-stop] --yes
  snapshot <vmid|name> <snapname> [--description txt] [--vmstate] --yes
  rollback <vmid|name> <snapname> [--start] --yes
  backup <vmid|name> [--storage id] [--mode snapshot|suspend|stop] [--notes txt] [--protected] --yes
  set <vmid|name> key=value ... --yes   (memory=4096 cores=2 onboot=1 ...)
  resize <vmid|name> <disk> +<size> --yes
  raw-post <path> ['<json>'] --yes
  raw-put <path> ['<json>'] --yes

Global: --node <name> (default: first node)`;

if (!cmd || cmd === "help" || !commands[cmd]) {
  if (cmd && cmd !== "help") console.error(`unknown command: ${cmd}\n`);
  console.log(HELP);
  process.exit(cmd && cmd !== "help" ? 1 : 0);
}
try {
  await commands[cmd]();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
