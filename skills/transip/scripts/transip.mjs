#!/usr/bin/env node
// TransIP CLI helper (REST API v6). Reads ~/.claude/credentials/transip
// (TRANSIP_LOGIN, TRANSIP_KEY_FILE); env vars override. The private key is a PEM file
// next to it (transip.key). Auth: sign the JSON body with RSA-SHA512, get a short-lived
// bearer token. Reads use a read-only token; changes use a read/write token.
//
// Read-only commands run freely. Commands that change state (set-nameservers, dns-add,
// dns-update, raw-post/patch/put) require --yes; without it they print a dry run.
// There are deliberately no delete or registration commands: do those in the TransIP panel.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

const BASE = "https://api.transip.nl/v6";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "transip");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const login = pick("TRANSIP_LOGIN");
  const keyFile = pick("TRANSIP_KEY_FILE") || join(homedir(), ".claude", "credentials", "transip.key");
  if (!login) {
    console.error(`Could not load TransIP config: set TRANSIP_LOGIN in ${file}`);
    process.exit(2);
  }
  let key;
  try { key = readFileSync(keyFile, "utf8"); } catch {
    console.error(`Could not read private key at ${keyFile}`);
    process.exit(2);
  }
  return { login, key };
}
const cfg = loadConfig();

const tokens = {};
async function token(write) {
  const kind = write ? "rw" : "ro";
  if (tokens[kind]) return tokens[kind];
  const body = JSON.stringify({
    login: cfg.login,
    nonce: crypto.randomBytes(8).toString("hex"),
    read_only: !write,
    expiration_time: "5 minutes",
    label: "claude-" + Date.now(),
    global_key: true,
  });
  const sig = crypto.sign("RSA-SHA512", Buffer.from(body), cfg.key).toString("base64");
  const r = await fetch(`${BASE}/auth`, { method: "POST", headers: { "Content-Type": "application/json", Signature: sig }, body });
  const j = await r.json().catch(() => ({}));
  if (!j.token) throw new Error(`auth failed: HTTP ${r.status} ${j.error || ""}`);
  return (tokens[kind] = j.token);
}

async function api(method, path, body) {
  const write = method !== "GET";
  const r = await fetch(`${BASE}/${path.replace(/^\/+/, "")}`, {
    method,
    headers: { Authorization: "Bearer " + (await token(write)), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 400)}`);
  return data;
}
const get = (p) => api("GET", p);

// ---- redaction (auth codes, keys) ----
const SECRET_KEY = /(auth[-_]?code|priv(ate)?[-_]?key|secret|passw(or)?d|token)/i;
function redact(v, k = "") {
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, redact(vv, kk)]));
  return SECRET_KEY.test(k) && v ? "<redacted>" : v;
}
const out = (v) => console.log(JSON.stringify(redact(v), null, 2));

const args = process.argv.slice(2);
const yes = args.includes("--yes");
const pos = args.filter((a) => !a.startsWith("--"));
const flag = (n) => { const i = args.indexOf("--" + n); return i >= 0 ? args[i + 1] : undefined; };
const [cmd, a1, a2, a3, a4] = pos;

function need(v, usage) { if (!v) { console.error("usage: " + usage); process.exit(1); } }
async function change(method, path, body) {
  if (!yes) {
    console.log(`DRY RUN (add --yes to send): ${method} ${path}`);
    console.log(JSON.stringify(body, null, 2));
    return;
  }
  const r = await api(method, path, body);
  console.log("done", r ?? "");
}

const HELP = `TransIP helper: node transip.mjs <command>

Read-only:
  overview                          domains with expiry-relevant flags, nameservers
  domains                           list domains
  domain <name>                     details (renewal, lock, DNSSEC, auto-renew)
  nameservers <name>
  dns <name>                        DNS records on TransIP nameservers
  dnssec <name>
  contacts <name>                   WHOIS contacts
  availability <name>               is a domain free to register
  raw <path>                        any GET /v6/<path>

Change (confirm first, needs --yes):
  set-nameservers <name> ns1,ns2,... [--yes]
  dns-add <name> <record-name> <type> <content> [--ttl 3600] [--yes]
  dns-update <name> <record-name> <type> <content> [--ttl 3600] [--yes]
  raw-post|raw-patch|raw-put <path> '<json>' [--yes]
`;

try {
  switch (cmd) {
    case "domains": out((await get("domains")).domains.map((d) => d.name)); break;
    case "overview": {
      const { domains } = await get("domains");
      const rows = [];
      for (const d of domains) {
        const ns = await get(`domains/${d.name}/nameservers`).catch(() => ({ nameservers: [] }));
        rows.push({
          name: d.name, renewalDate: d.renewalDate,
          isTransferLocked: d.isTransferLocked, isWhitelabel: d.isWhitelabel, cancellationStatus: d.cancellationStatus,
          nameservers: ns.nameservers.map((n) => n.hostname),
        });
      }
      out(rows); break;
    }
    case "domain": need(a1, "domain <name>"); out((await get(`domains/${a1}`)).domain); break;
    case "nameservers": need(a1, "nameservers <name>"); out(await get(`domains/${a1}/nameservers`)); break;
    case "dns": need(a1, "dns <name>"); out((await get(`domains/${a1}/dns`)).dnsEntries); break;
    case "dnssec": need(a1, "dnssec <name>"); out(await get(`domains/${a1}/dnssec`)); break;
    case "contacts": need(a1, "contacts <name>"); out(await get(`domains/${a1}/contacts`)); break;
    case "availability": need(a1, "availability <name>"); out(await get(`domain-availability/${a1}`)); break;
    case "raw": need(a1, "raw <path>"); out(await get(a1)); break;
    case "set-nameservers": {
      need(a2, "set-nameservers <name> ns1,ns2,...");
      await change("PUT", `domains/${a1}/nameservers`, { nameservers: a2.split(",").map((h) => ({ hostname: h.trim() })) });
      break;
    }
    case "dns-add": case "dns-update": {
      need(a4, `${cmd} <name> <record-name> <type> <content> [--ttl N]`);
      const dnsEntry = { name: a2, expire: Number(flag("ttl") || 3600), type: a3.toUpperCase(), content: a4 };
      await change(cmd === "dns-add" ? "POST" : "PATCH", `domains/${a1}/dns`, { dnsEntry });
      break;
    }
    case "raw-post": case "raw-patch": case "raw-put": {
      need(a2, `${cmd} <path> '<json>'`);
      if (/\/(auth-code|transfer)/.test(a1)) { console.error("blocked: do this in the TransIP panel"); process.exit(1); }
      await change(cmd.slice(4).toUpperCase(), a1, JSON.parse(a2));
      break;
    }
    default: console.log(HELP);
  }
} catch (e) {
  console.error(String(e.message || e));
  process.exit(1);
}
