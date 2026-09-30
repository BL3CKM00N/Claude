#!/usr/bin/env node
// Mailcow CLI helper. Reads ~/.claude/credentials/mailcow
// (MAILCOW_URL, MAILCOW_API_KEY, optional MAILCOW_SSH_HOST, default "mail"); env vars override.
//
// The API key is IP-restricted to the mail host (127.0.0.1, 172.22.1.0/24), so every
// call is made FROM the mail host over ssh (curl against https://127.0.0.1/api/v1).
// The key and request body travel over ssh stdin as a curl config, never as argv.
//
// Read-only commands run freely. Commands that change state (add-*, edit-*, raw-post)
// require --yes; without it they only print what they WOULD send. There are
// deliberately no delete commands: do those in the Mailcow UI.
//
// Run with no args to print the command list.

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "mailcow");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const pick = (k) => process.env[k] || vals[k];
  const key = pick("MAILCOW_API_KEY");
  if (!key) {
    console.error(`Could not load Mailcow config: set MAILCOW_API_KEY in ${file}`);
    process.exit(2);
  }
  return { key, sshHost: pick("MAILCOW_SSH_HOST") || "mail", url: pick("MAILCOW_URL") || "" };
}
const cfg = loadConfig();

// quote a value for a curl config file ("..." with \\ and \" escapes)
const q = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

function api(method, path, body) {
  const url = `https://127.0.0.1/api/v1/${path.replace(/^\/+/, "")}`;
  const lines = [
    "silent", "insecure", "max-time = 60",
    `url = ${q(url)}`,
    `request = ${q(method)}`,
    `header = ${q("X-API-Key: " + cfg.key)}`,
    'write-out = "\\n__HTTP__%{http_code}"', // backslash-n escape, not a raw newline
  ];
  if (body !== undefined) {
    lines.push(`header = ${q("Content-Type: application/json")}`);
    lines.push(`data-binary = ${q(JSON.stringify(body))}`);
  }
  const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", cfg.sshHost, "curl -K -"], {
    input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0 && !r.stdout) {
    throw new Error(`ssh ${cfg.sshHost} failed: ${(r.stderr || "").trim().slice(0, 300)}`);
  }
  const idx = r.stdout.lastIndexOf("\n__HTTP__");
  const text = idx >= 0 ? r.stdout.slice(0, idx) : r.stdout;
  const code = idx >= 0 ? Number(r.stdout.slice(idx + 9).trim()) : 0;
  let data;
  try { data = text.trim() === "" ? null : JSON.parse(text); } catch { data = text; }
  if (code >= 400 || (data && !Array.isArray(data) && data.type === "error")) {
    throw new Error(`${method} ${path}: HTTP ${code} ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 400)}`);
  }
  if (data === null || data === "") throw new Error(`${method} ${path}: empty response (HTTP ${code}); wrong path or key not accepted`);
  return data;
}
const get = (p) => api("GET", p);

// ---- redaction ----
const SECRET_KEY = /(priv(ate)?[-_]?key|privkey|secret|passw(or)?d|passwd|hash|token|api[-_]?key)/i;
function redact(v, k = "") {
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") {
    const o = {};
    for (const [kk, vv] of Object.entries(v)) o[kk] = redact(vv, kk);
    return o;
  }
  if (SECRET_KEY.test(k) && v !== "" && v != null && typeof v !== "boolean" && typeof v !== "number") return "***";
  return v;
}
const out = (v) => console.log(JSON.stringify(redact(v), null, 2));

function table(rows, cols) {
  if (!rows.length) { console.log("(none)"); return; }
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join("  "));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  "));
}

// ---- args ----
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    const nxt = argv[i + 1];
    if (nxt !== undefined && !nxt.startsWith("--") && !["yes", "json", "password-stdin"].includes(k)) { flags[k] = nxt; i++; }
    else flags[k] = true;
  } else pos.push(a);
}
const [cmd, ...args] = pos;
const YES = flags.yes === true;

function mutate(desc, method, path, body) {
  if (!YES) {
    console.log(`DRY RUN (add --yes after the user confirms): ${desc}`);
    console.log(`${method} ${path}`);
    if (body) console.log(JSON.stringify(redact(body), null, 2));
    return;
  }
  const r = api(method, path, body);
  out(r);
}

function help() {
  console.log(`mailcow.mjs: Mailcow API helper (calls run on the mail host via ssh). Writes need --yes after the user confirms.

Read
  overview                     version, containers, domains/mailboxes/aliases counts, queue
  containers                   container status
  domains | domain <name>      domains table / one domain
  mailboxes [domain]           mailboxes table
  mailbox <address>            one mailbox (quota, active, last login)
  aliases [filter]             aliases table (id, address, goto, active)
  alias <id>                   one alias
  alias-domains                alias domains
  dkim <domain>                DKIM public key and selector
  logs <type> [count]          postfix|dovecot|sogo|netfilter|rspamd-history|autodiscover|watchdog|acme|api (default 50)
  queue                        postfix mail queue
  fail2ban                     mailcow netfilter config and banned IPs
  raw <path>                   any GET /api/v1/<path>

Change (dry run without --yes)
  add-alias <address> <goto[,goto2]> [--comment txt] [--inactive]
  edit-alias <id> [--goto a,b] [--active 0|1] [--comment txt]
  add-domain <domain> [--description txt] [--mailboxes N] [--quota MiB]
  add-mailbox <address> --name "Full Name" --password-stdin [--quota MiB]
  raw-post <path> '<json>'     POST /api/v1/<path> (never use for deletes)
No delete commands on purpose: delete things in the Mailcow UI.`);
}

async function main() {
  switch (cmd) {
    case undefined: case "help": case "--help": return help();

    case "overview": {
      const [ver, cont, doms, mbx, als, mq] = [
        get("get/status/version"), get("get/status/containers"), get("get/domain/all"),
        get("get/mailbox/all"), get("get/alias/all"), get("get/mailq/all"),
      ];
      console.log(`Mailcow version: ${ver.version ?? JSON.stringify(ver)}`);
      const cs = Object.entries(cont).map(([n, c]) => ({ name: n, state: c.state, started: c.started_at?.slice(0, 19) }));
      console.log(`Containers: ${cs.filter((c) => c.state === "running").length}/${cs.length} running`);
      for (const c of cs.filter((c) => c.state !== "running")) console.log(`  NOT RUNNING: ${c.name} (${c.state})`);
      console.log(`Domains: ${doms.length} | Mailboxes: ${mbx.length} | Aliases: ${als.length} | Queue: ${Array.isArray(mq) ? mq.length : "?"} message(s)`);
      return;
    }
    case "containers": {
      const c = get("get/status/containers");
      table(Object.entries(c).map(([name, v]) => ({ name, state: v.state, image: (v.image || "").split("/").pop(), started: (v.started_at || "").slice(0, 19) })), ["name", "state", "image", "started"]);
      return;
    }
    case "domains": {
      const d = get("get/domain/all");
      table(d.map((x) => ({ domain: x.domain_name, active: x.active, mailboxes: `${x.mboxes_in_domain}/${x.max_num_mboxes_for_domain}`, aliases: `${x.aliases_in_domain}/${x.max_num_aliases_for_domain}`, quota_MiB: x.max_quota_for_domain / 1048576, dkim: x.dkim_selector ?? "" })), ["domain", "active", "mailboxes", "aliases", "quota_MiB"]);
      return;
    }
    case "domain": if (!args[0]) throw new Error("usage: domain <name>"); return out(get(`get/domain/${encodeURIComponent(args[0])}`));
    case "mailboxes": {
      const m = get(args[0] ? `get/mailbox/all/${encodeURIComponent(args[0])}` : "get/mailbox/all");
      table(m.map((x) => ({ address: x.username, name: x.name, active: x.active, quota_used_MiB: Math.round((x.quota_used || 0) / 1048576), last_imap: x.last_imap_login ? new Date(x.last_imap_login * 1000).toISOString().slice(0, 10) : "never" })), ["address", "name", "active", "quota_used_MiB", "last_imap"]);
      return;
    }
    case "mailbox": if (!args[0]) throw new Error("usage: mailbox <address>"); return out(get(`get/mailbox/${encodeURIComponent(args[0])}`));
    case "aliases": {
      let a = get("get/alias/all");
      if (args[0]) a = a.filter((x) => `${x.address} ${x.goto}`.toLowerCase().includes(args[0].toLowerCase()));
      table(a.map((x) => ({ id: x.id, address: x.address, goto: x.goto, active: x.active, comment: x.private_comment ?? "" })), ["id", "address", "goto", "active", "comment"]);
      return;
    }
    case "alias": if (!args[0]) throw new Error("usage: alias <id>"); return out(get(`get/alias/${encodeURIComponent(args[0])}`));
    case "alias-domains": return out(get("get/alias-domain/all"));
    case "dkim": if (!args[0]) throw new Error("usage: dkim <domain>"); return out(get(`get/dkim/${encodeURIComponent(args[0])}`));
    case "logs": {
      if (!args[0]) throw new Error("usage: logs <type> [count]");
      return out(get(`get/logs/${encodeURIComponent(args[0])}/${Number(args[1]) || 50}`));
    }
    case "queue": return out(get("get/mailq/all"));
    case "fail2ban": return out(get("get/fail2ban"));
    case "raw": if (!args[0]) throw new Error("usage: raw <path>"); return out(get(args[0]));

    case "add-alias": {
      if (args.length < 2) throw new Error("usage: add-alias <address> <goto[,goto2]> [--comment txt] [--inactive]");
      const body = { address: args[0], goto: args[1], active: flags.inactive ? "0" : "1", sogo_visible: "1" };
      if (flags.comment) body.private_comment = String(flags.comment);
      return mutate(`create alias ${args[0]} -> ${args[1]}`, "POST", "add/alias", body);
    }
    case "edit-alias": {
      if (!args[0]) throw new Error("usage: edit-alias <id> [--goto a,b] [--active 0|1] [--comment txt]");
      const attr = {};
      if (flags.goto) attr.goto = String(flags.goto);
      if (flags.active !== undefined) attr.active = String(flags.active);
      if (flags.comment) attr.private_comment = String(flags.comment);
      if (!Object.keys(attr).length) throw new Error("nothing to change: pass --goto, --active or --comment");
      return mutate(`edit alias id ${args[0]}`, "POST", "edit/alias", { items: [args[0]], attr });
    }
    case "add-domain": {
      if (!args[0]) throw new Error("usage: add-domain <domain> [--description txt] [--mailboxes N] [--quota MiB]");
      const body = { domain: args[0], description: String(flags.description || ""), aliases: "400", mailboxes: String(flags.mailboxes || 10), defquota: "3072", maxquota: String(flags.quota || 10240), quota: String(flags.quota || 10240), active: "1", restart_sogo: "10" };
      return mutate(`create domain ${args[0]}`, "POST", "add/domain", body);
    }
    case "add-mailbox": {
      if (!args[0] || !args[0].includes("@")) throw new Error("usage: add-mailbox <address> --name \"Full Name\" --password-stdin [--quota MiB]");
      const [local, domain] = args[0].split("@");
      let password = "";
      if (flags["password-stdin"]) password = readFileSync(0, "utf8").replace(/\r?\n$/, "");
      if (YES && password.length < 12) throw new Error("password missing or shorter than 12 chars: pipe it in with --password-stdin");
      const body = { local_part: local, domain, name: String(flags.name || local), quota: String(flags.quota || 3072), password, password2: password, active: "1", force_pw_update: "0", tls_enforce_in: "1", tls_enforce_out: "1" };
      return mutate(`create mailbox ${args[0]}`, "POST", "add/mailbox", body);
    }
    case "raw-post": {
      if (args.length < 2) throw new Error("usage: raw-post <path> '<json>'");
      let body; try { body = JSON.parse(args[1]); } catch { throw new Error("body must be valid JSON"); }
      if (/(^|\/)delete(\/|$)/i.test(args[0].replace(/^\/+/, "").replace(/^api\/v1\//, ""))) throw new Error("delete endpoints are blocked in this helper; use the Mailcow UI");
      return mutate(`POST ${args[0]}`, "POST", args[0], body);
    }
    default: console.error(`unknown command: ${cmd}\n`); help(); process.exit(1);
  }
}

try { await main(); } catch (e) { console.error(e.message); process.exit(1); }
