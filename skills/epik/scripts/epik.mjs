#!/usr/bin/env node
// Epik registrar CLI helper (User API v2). Reads ~/.claude/credentials/epik (EPIK_SIGNATURE);
// env vars override. Auth = SIGNATURE query param + the caller's IP whitelisted in the Epik
// profile (API Settings). The signature is never printed (URLs are not logged).
//
// Read-only commands run freely. raw-post/raw-put need --yes; without it they print a dry run.
// There are deliberately no delete commands: do those in the Epik panel.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "https://usersapiv2.epik.com/v2";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "epik");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const sig = process.env.EPIK_SIGNATURE || vals.EPIK_SIGNATURE;
  if (!sig) { console.error(`Could not load Epik config: set EPIK_SIGNATURE in ${file}`); process.exit(2); }
  return { sig };
}
const cfg = loadConfig();

async function api(method, path, body) {
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`${BASE}/${path.replace(/^\/+/, "")}${sep}SIGNATURE=${encodeURIComponent(cfg.sig)}`, {
    method,
    headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!r.ok || data === null) {
    const msg = data ? JSON.stringify(data).slice(0, 400) : /Page not found/.test(text) ? "endpoint not found" : text.slice(0, 200);
    throw new Error(`${method} ${path}: HTTP ${r.status} ${msg}`);
  }
  return data;
}
const get = (p) => api("GET", p);
const out = (v) => console.log(JSON.stringify(v, null, 2));

const args = process.argv.slice(2);
const yes = args.includes("--yes");
const [cmd, a1, a2] = args.filter((a) => !a.startsWith("--"));
const need = (v, u) => { if (!v) { console.error("usage: " + u); process.exit(1); } };

const HELP = `Epik helper: node epik.mjs <command>

Read-only:
  overview                 all domains: expiry, lock, auto-renew, nameservers
  domains                  raw domain list (all pages)
  records <domain>         DNS records (only meaningful if the domain uses Epik nameservers)
  whois <domain>           registrant/admin contacts, privacy flag
  raw <path>               any GET /v2/<path>

Change (confirm first, needs --yes):
  raw-post|raw-put <path> '<json>' [--yes]
`;

try {
  switch (cmd) {
    case "domains": case "overview": {
      let page = 1, all = [];
      for (;;) {
        const j = await get(`domains?page=${page}`);
        all.push(...j.data);
        if (page >= (j.meta?.total_pages || 1)) break;
        page++;
      }
      out(cmd === "domains" ? all : all.map(({ domain, expiration_date, locked, registrar_lock, auto_renew, name_servers }) => ({ domain, expiration_date, auto_renew, locked, registrar_lock, name_servers })));
      break;
    }
    case "records": need(a1, "records <domain>"); out((await get(`domains/${a1}/records`)).data); break;
    case "whois": need(a1, "whois <domain>"); out((await get(`domains/${a1}/whois`)).data); break;
    case "raw": need(a1, "raw <path>"); out(await get(a1)); break;
    case "raw-post": case "raw-put": {
      need(a2, `${cmd} <path> '<json>'`);
      const method = cmd.slice(4).toUpperCase(), body = JSON.parse(a2);
      if (!yes) { console.log(`DRY RUN (add --yes to send): ${method} ${a1}\n${JSON.stringify(body, null, 2)}`); break; }
      console.log("done", JSON.stringify(await api(method, a1, body)));
      break;
    }
    default: console.log(HELP);
  }
} catch (e) { console.error(String(e.message || e)); process.exit(1); }
