#!/usr/bin/env node
// Uptime Kuma CLI helper (read-only). Reads ~/.claude/credentials/uptimekuma
// (UPTIMEKUMA_BASE_URL, UPTIMEKUMA_API_KEY), env vars override.
//
// Uptime Kuma API keys (uk1_...) only unlock the Prometheus /metrics endpoint
// (HTTP basic auth, empty user, key as password). Everything here is parsed
// from that endpoint, plus the public status-page JSON (no key needed).
// There is no write access; editing monitors needs the web UI.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "uptimekuma");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const baseUrl = (pick("UPTIMEKUMA_BASE_URL") || "").replace(/\/+$/, "");
  const key = pick("UPTIMEKUMA_API_KEY");
  if (!baseUrl || !key) {
    console.error(`Could not load config: set UPTIMEKUMA_BASE_URL and UPTIMEKUMA_API_KEY in ${file}`);
    process.exit(2);
  }
  return { baseUrl, auth: "Basic " + Buffer.from(`:${key}`).toString("base64") };
}

const cfg = loadConfig();

async function get(path, { auth = true } = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    headers: auth ? { authorization: cfg.auth } : {},
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text;
}

// Parse Prometheus text into { metric: [{labels, value}] }.
function parseMetrics(text) {
  const out = {};
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^([a-zA-Z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)$/);
    if (!m) continue;
    const labels = {};
    for (const l of (m[2] || "").matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]] = l[2];
    (out[m[1]] ||= []).push({ labels, value: Number(m[3]) });
  }
  return out;
}

const STATUS = { 0: "DOWN", 1: "UP", 2: "PENDING", 3: "MAINTENANCE" };

async function monitors() {
  const m = parseMetrics(await get("/metrics"));
  const by = new Map();
  const slot = (l) => {
    if (!by.has(l.monitor_id)) by.set(l.monitor_id, { id: l.monitor_id, name: l.monitor_name, type: l.monitor_type,
      target: l.monitor_url !== "null" ? l.monitor_url : l.monitor_hostname !== "null" ? l.monitor_hostname + (l.monitor_port !== "null" ? ":" + l.monitor_port : "") : "" });
    return by.get(l.monitor_id);
  };
  for (const s of m.monitor_status || []) slot(s.labels).status = STATUS[s.value] ?? String(s.value);
  for (const s of m.monitor_response_time || []) slot(s.labels).ms = s.value;
  for (const s of m.monitor_cert_days_remaining || []) slot(s.labels).certDays = s.value;
  for (const s of m.monitor_cert_is_valid || []) slot(s.labels).certValid = s.value === 1;
  return [...by.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

const pad = (s, n) => String(s ?? "").padEnd(n);
function table(rows) {
  console.log(pad("ID", 4) + pad("STATUS", 13) + pad("MS", 7) + pad("CERT", 8) + pad("NAME", 26) + "TARGET");
  for (const r of rows)
    console.log(pad(r.id, 4) + pad(r.status, 13) + pad(r.ms ?? "-", 7) + pad(r.certDays != null ? r.certDays + "d" : "-", 8) + pad(r.name, 26) + r.target);
}

const [cmd, ...args] = process.argv.slice(2);
const flag = (f) => args.includes(f);
const pos = args.filter((a) => !a.startsWith("--"));

const HELP = `Uptime Kuma helper (read-only, via API key on /metrics)

  overview                  Counts + anything DOWN/PENDING + certs expiring soon
  monitors [filter]         All monitors: status, response ms, cert days, target
  down                      Only monitors not UP
  certs                     Monitors with TLS certs, soonest expiry first
  monitor <name|id>         One monitor as JSON
  metrics [filter]          Raw Prometheus text (optional substring filter)
  status-page <slug>        Public status page JSON (no key needed)
  status-page-heartbeats <slug>   Public heartbeat data for a status page
`;

try {
  if (!cmd || cmd === "help") { console.log(HELP); }
  else if (cmd === "overview") {
    const ms = await monitors();
    const count = {};
    for (const r of ms) count[r.status] = (count[r.status] || 0) + 1;
    console.log(`${ms.length} monitors: ` + Object.entries(count).map(([k, v]) => `${v} ${k}`).join(", "));
    const bad = ms.filter((r) => r.status !== "UP");
    if (bad.length) { console.log("\nNot up:"); table(bad); } else console.log("All monitors UP.");
    const soon = ms.filter((r) => r.certDays != null && (r.certDays < 14 || r.certValid === false));
    if (soon.length) { console.log("\nCert expiring <14d or invalid:"); table(soon); }
  }
  else if (cmd === "monitors") {
    const f = (pos[0] || "").toLowerCase();
    table((await monitors()).filter((r) => !f || `${r.name} ${r.target}`.toLowerCase().includes(f)));
  }
  else if (cmd === "down") { const b = (await monitors()).filter((r) => r.status !== "UP"); b.length ? table(b) : console.log("Nothing down."); }
  else if (cmd === "certs") table((await monitors()).filter((r) => r.certDays != null).sort((a, b) => a.certDays - b.certDays));
  else if (cmd === "monitor") {
    const q = (pos[0] || "").toLowerCase();
    const hit = (await monitors()).filter((r) => r.id === q || r.name.toLowerCase() === q || r.name.toLowerCase().includes(q));
    if (!hit.length) throw new Error(`No monitor matching "${pos[0]}"`);
    console.log(JSON.stringify(hit.length === 1 ? hit[0] : hit, null, 2));
  }
  else if (cmd === "metrics") {
    const f = pos[0];
    const t = await get("/metrics");
    console.log(f ? t.split("\n").filter((l) => l.includes(f)).join("\n") : t);
  }
  else if (cmd === "status-page" && pos[0]) console.log(JSON.stringify(JSON.parse(await get(`/api/status-page/${pos[0]}`, { auth: false })), null, 2));
  else if (cmd === "status-page-heartbeats" && pos[0]) console.log(JSON.stringify(JSON.parse(await get(`/api/status-page/heartbeat/${pos[0]}`, { auth: false })), null, 2));
  else { console.error(`Unknown command "${cmd}"\n`); console.log(HELP); process.exit(1); }
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
