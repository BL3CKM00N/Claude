#!/usr/bin/env node
// Uptime Kuma management over socket.io (needs a login, unlike the API key).
// Reads UPTIMEKUMA_BASE_URL, UPTIMEKUMA_USERNAME, UPTIMEKUMA_PASSWORD from
// ~/.claude/credentials/uptimekuma (env vars override). Never prints them.
//
//   list                 monitors as Uptime Kuma sees them (id, type, name, active)
//   notifications        configured notification channels (names only)
//   plan                 the default monitor set and which ones already exist (no changes)
//   apply [--yes]        create the missing monitors from the plan (dry run without --yes)
//   pause|resume <id> --yes
//   delete <id> --yes
//   clear-history --yes       wipe all heartbeats and stats, keep monitors
//   notify-all <notifId> --yes   attach a notification channel to every monitor
//   tags [--yes]          show/apply the label scheme (Public, Infra, Mail, AuxRoom); dry run without --yes
//   seturl <id> <url> --yes   change a monitor's URL
//   add <http|ping|port> <name> <target> [--port N] [--tag Public|Infra|Mail] [--ignore-tls] [--notify <id>] --yes
//                        create one monitor (http target = URL, ping/port target = host); dry run without --yes
//
// Monitors are matched by exact name, so re-running apply is safe.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
const { io } = createRequire(import.meta.url)("../node_modules/socket.io-client");

const file = join(homedir(), ".claude", "credentials", "uptimekuma");
const vals = {};
try { for (const l of readFileSync(file, "utf8").split("\n")) { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, ""); } } catch {}
const pick = (k) => process.env[k] || vals[k];
const base = (pick("UPTIMEKUMA_BASE_URL") || "").replace(/\/+$/, "");
const user = pick("UPTIMEKUMA_USERNAME"), pass = pick("UPTIMEKUMA_PASSWORD");

const http = (name, url, extra = {}) => ({ type: "http", name, url, accepted_statuscodes: ["200-299", "300-399"], ...extra });
const PLAN = [
  http("AuxRoom", "https://auxroom.flashba.ng"),
  http("d44n.nl", "https://d44n.nl"),
  http("d44n.me", "https://d44n.me"),
  http("d44n.dev", "https://d44n.dev"),
  http("flashba.ng", "https://flashba.ng"),
  { type: "ping", name: "VPS Proxy", hostname: "94.75.223.130" },
  http("Proxmox", "https://server.home.flashba.ng:8006", { ignoreTls: true }),
  http("TrueNAS", "https://storage.home.flashba.ng", { ignoreTls: true }),
  http("OPNsense", "http://router.home.flashba.ng"),
  http("Dokploy", "http://deployment.home.flashba.ng:3000"),
  { type: "port", name: "Mail SMTP", hostname: "d44n.email", port: 25 },
  { type: "port", name: "Mail IMAPS", hostname: "d44n.email", port: 993 },
];

const defaults = {
  method: "GET", interval: 60, retryInterval: 60, resendInterval: 0, maxretries: 2, timeout: 48,
  ignoreTls: false, upsideDown: false, maxredirects: 10, accepted_statuscodes: ["200-299"],
  expiryNotification: false, notificationIDList: {}, dns_resolve_type: "A", dns_resolve_server: "1.1.1.1",
  proxyId: null, conditions: [], packetSize: 56, ping_count: 1, ping_numeric: true, ping_per_request_timeout: 2,
  httpBodyEncoding: "json", kafkaProducerBrokers: [], kafkaProducerSaslOptions: { mechanism: "None" }, rabbitmqNodes: [],
};

const [cmd, ...args] = process.argv.slice(2);
const yes = args.includes("--yes");
if (!cmd) { console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 17).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
if (!base || !user || !pass) { console.error(`Set UPTIMEKUMA_BASE_URL, UPTIMEKUMA_USERNAME, UPTIMEKUMA_PASSWORD in ${file}`); process.exit(2); }

const socket = io(base, { transports: ["websocket"], reconnection: false });
const call = (ev, ...a) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`${ev}: timeout`)), 30000); socket.emit(ev, ...a, (r) => { clearTimeout(t); res(r); }); });
const fail = (m) => { console.error(m); socket.close(); process.exit(1); };

let list = {}, notifs = [];
socket.on("notificationList", (l) => { notifs = l; });
socket.on("monitorList", (l) => { list = l; });
socket.on("connect_error", (e) => fail(`connect error: ${e.message}`));

await new Promise((res) => socket.on("connect", res));
const login = await call("login", { username: user, password: pass, token: "" });
if (!login.ok) fail(`login failed: ${login.msg}`);
await new Promise((r) => setTimeout(r, 1500)); // let monitorList arrive

const mons = Object.values(list);
try {
  if (cmd === "list") for (const m of mons.sort((a, b) => a.id - b.id)) console.log(`${m.id}\t${m.type}\t${m.active ? "active" : "paused"}\t${m.name}`);
  else if (cmd === "notifications") for (const n of notifs) { let c = {}; try { c = JSON.parse(n.config); } catch {} console.log(`${n.id}\t${c.type || "?"}\t${n.name}\tdefault=${!!n.isDefault}\tactive=${!!n.active}`); }
  else if (cmd === "plan" || cmd === "apply") {
    const have = new Set(mons.map((m) => m.name));
    const todo = PLAN.filter((p) => !have.has(p.name));
    for (const p of PLAN) console.log(`${have.has(p.name) ? "exists " : "missing"}  ${p.type.padEnd(5)} ${p.name.padEnd(14)} ${p.url || p.hostname + (p.port ? ":" + p.port : "")}`);
    if (cmd === "apply") {
      if (!yes) console.log(`\nDry run: would create ${todo.length}. Re-run with --yes.`);
      else for (const p of todo) { const r = await call("add", { ...defaults, ...p }); console.log(`${r.ok ? "created" : "FAILED "} ${p.name}${r.ok ? ` (id ${r.monitorID})` : ": " + r.msg}`); }
    }
  }
  else if (["pause", "resume", "delete"].includes(cmd)) {
    const id = Number(args.find((a) => /^\d+$/.test(a)));
    if (!id) fail("need a monitor id");
    if (!yes) console.log(`Would ${cmd} monitor ${id} (${list[id]?.name}). Re-run with --yes.`);
    else { const r = await call({ pause: "pauseMonitor", resume: "resumeMonitor", delete: "deleteMonitor" }[cmd], id); console.log(r.ok ? "done" : `failed: ${r.msg}`); }
  }
  else if (cmd === "clear-history") {
    if (!yes) console.log("Would clear ALL heartbeat history and statistics for every monitor (monitors are kept). Re-run with --yes.");
    else { const r = await call("clearStatistics"); console.log(r.ok ? "done" : `failed: ${r.msg}`); }
  }
  else if (cmd === "notify-all") {
    const nid = Number(args.find((a) => /^\d+$/.test(a)));
    if (!nid || !notifs.some((n) => n.id === nid)) fail("usage: notify-all <notifId> --yes (see: notifications)");
    const todo = mons.filter((m) => !(m.notificationIDList || {})[nid]);
    console.log(`${todo.length} of ${mons.length} monitors lack notification ${nid}`);
    if (yes) for (const m of todo) { const r = await call("editMonitor", { ...m, notificationIDList: { ...(m.notificationIDList || {}), [nid]: true } }); console.log(`${r.ok ? "ok    " : "FAILED"} ${m.name}${r.ok ? "" : ": " + r.msg}`); }
    else console.log("Dry run. Re-run with --yes.");
  }
  else if (cmd === "tags") {
    const GROUPS = {
      Public: { color: "#059669", names: ["CDN", "HomeAssistant", "Van Uden Electronics", "Bitwarden", "Zeldenroos Dev", "AuxRoom", "d44n.nl", "d44n.me", "d44n.dev", "flashba.ng"] },
      Infra: { color: "#4B5563", names: ["VPS Proxy", "Proxmox", "TrueNAS", "OPNsense", "Dokploy"] },
      Mail: { color: "#D97706", names: ["Mail", "Mail SMTP", "Mail IMAPS"] },
      AuxRoom: { color: "#1DB954", names: ["AuxRoom", "AuxRoom watcher", "AuxRoom health"] },
    };
    const existing = (await call("getTags")).tags || [];
    for (const [tname, g] of Object.entries(GROUPS)) {
      let tag = existing.find((x) => x.name === tname);
      const targets = mons.filter((m) => g.names.includes(m.name) && !(m.tags || []).some((x) => x.name === tname));
      console.log(`${tname}: tag ${tag ? "exists" : "missing"}, ${targets.length} monitors to label (${targets.map((m) => m.name).join(", ") || "none"})`);
      if (!yes) continue;
      if (!tag) { const r = await call("addTag", { name: tname, color: g.color }); if (!r.ok) fail(`addTag ${tname}: ${r.msg}`); tag = r.tag; }
      for (const m of targets) { const r = await call("addMonitorTag", tag.id, m.id, ""); if (!r.ok) console.log(`FAILED ${m.name}: ${r.msg}`); }
    }
    if (!yes) console.log("Dry run. Re-run with --yes.");
  }
  else if (cmd === "seturl") {
    const [id, url] = [Number(args[0]), args[1]];
    if (!id || !url || !list[id]) fail("usage: seturl <id> <url> --yes");
    if (!yes) console.log(`Would set monitor ${id} (${list[id].name}) URL ${list[id].url} -> ${url}. Re-run with --yes.`);
    else { const r = await call("editMonitor", { ...list[id], url }); console.log(r.ok ? "done" : `failed: ${r.msg}`); }
  }
  else if (cmd === "add") {
    const pos = []; const opt = {};
    for (let i = 0; i < args.length; i++) { const a = args[i]; if (a === "--yes" || a === "--ignore-tls") opt[a] = true; else if (["--port", "--tag", "--notify"].includes(a)) opt[a] = args[++i]; else pos.push(a); }
    const [type, name, target] = pos;
    if (!["http", "ping", "port"].includes(type) || !name || !target || (type === "port" && !opt["--port"])) fail("usage: add <http|ping|port> <name> <target> [--port N] [--tag Public|Infra|Mail] [--ignore-tls] [--notify <id>] --yes");
    if (mons.some((m) => m.name === name)) fail(`A monitor named "${name}" already exists`);
    const mon = type === "http" ? http(name, target, opt["--ignore-tls"] ? { ignoreTls: true } : {}) : type === "ping" ? { type, name, hostname: target } : { type, name, hostname: target, port: Number(opt["--port"]) };
    if (opt["--notify"]) mon.notificationIDList = { [Number(opt["--notify"])]: true };
    console.log(`${yes ? "Creating" : "Would create"} ${type} monitor "${name}" -> ${target}${opt["--port"] ? ":" + opt["--port"] : ""}${opt["--tag"] ? ` (tag ${opt["--tag"]})` : ""}`);
    if (yes) {
      const r = await call("add", { ...defaults, ...mon });
      if (!r.ok) fail(`failed: ${r.msg}`);
      console.log(`created (id ${r.monitorID})`);
      if (opt["--tag"]) {
        const tag = ((await call("getTags")).tags || []).find((x) => x.name === opt["--tag"]);
        if (!tag) console.log(`tag "${opt["--tag"]}" not found, monitor left untagged`);
        else { const t = await call("addMonitorTag", tag.id, r.monitorID, ""); console.log(t.ok ? "tagged" : `tag failed: ${t.msg}`); }
      }
    } else console.log("Dry run. Re-run with --yes.");
  }
  else fail(`Unknown command ${cmd}`);
} catch (e) { fail(e.message); }
socket.close();
