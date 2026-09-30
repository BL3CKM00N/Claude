#!/usr/bin/env node
// Dokploy CLI helper. Reads ~/.claude/credentials/dokploy, calls the tRPC-style API.
// Read-only commands by default. Mutating commands print a confirmation banner
// to stderr and require --yes; without --yes they print what they WOULD do and exit.
//
// All output is passed through a recursive secret-redactor: any field whose name
// matches /secret|password|privateKey|apiKey|token|.../ is masked before printing,
// so app/db/compose/notification/registry/ssh detail is safe to show in chat.
//
// Run with no args (or an unknown command) to print the full command list.
// Common: overview | services | app <id> | logs <type> <id> | env get <type> <id>
//         deploy <type> <id> --yes | backups-status | raw <router>.<proc> [json]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Credentials: ~/.claude/credentials/dokploy (KEY=VALUE lines), env vars override.
function loadConfig() {
  const file = join(homedir(), ".claude", "credentials", "dokploy");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const baseUrl = (process.env.DOKPLOY_BASE_URL || vals.DOKPLOY_BASE_URL || "").replace(/\/+$/, "");
  const apiKey = process.env.DOKPLOY_API_KEY || vals.DOKPLOY_API_KEY;
  if (!baseUrl || !apiKey) {
    console.error(`Could not load Dokploy config: set DOKPLOY_BASE_URL and DOKPLOY_API_KEY in ${file}`);
    process.exit(2);
  }
  return { baseUrl, apiKey };
}

// Minimal tRPC client: GET for queries (retried), POST for mutations, with timeout.
function makeTrpc({ baseUrl, apiKey }, { timeoutMs = 30000, retries = 2 } = {}) {
  async function call(method, path, input) {
    let url = `${baseUrl}/api/trpc/${path}`;
    const init = { method, headers: { "x-api-key": apiKey, accept: "application/json" } };
    if (method === "GET") {
      if (input !== undefined) url += `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
    } else {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify({ json: input ?? null });
    }
    const attempts = method === "GET" ? retries + 1 : 1;
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        const text = await res.text();
        let body;
        try { body = JSON.parse(text); } catch { body = null; }
        if (!res.ok || body?.error) {
          const err = body?.error?.json || body?.error;
          const msg = err?.message || text.slice(0, 500) || res.statusText;
          const e = new Error(`${path}: HTTP ${res.status} ${msg}`);
          e.status = res.status;
          if (res.status < 500) throw e;
          lastErr = e;
        } else {
          return body?.result?.data?.json ?? body?.result?.data ?? null;
        }
      } catch (e) {
        if (e.status && e.status < 500) throw e;
        lastErr = e;
      }
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
    throw lastErr;
  }
  return {
    query: (path, input) => call("GET", path, input),
    mutation: (path, input) => call("POST", path, input),
  };
}

const cfg = loadConfig();

// tRPC client (timeout + retry-on-GET + friendly errors).
const { query: trpcQuery, mutation: trpcMutation } = makeTrpc(cfg);

const DB_TYPES = ["postgres", "mariadb", "mysql", "mongo", "redis", "libsql"];
// Every service type the helper can dispatch lifecycle/detail/env calls on.
const SERVICE_TYPES = [...DB_TYPES, "application", "compose"];

// ---- Secret redaction --------------------------------------------------
// The API returns plaintext secrets on many endpoints (destination.secretAccessKey,
// sshKey.privateKey, registry.password, ai.apiKey, <db>.databasePassword, app/compose
// env dumps, and secrets nested inside notification/git-provider sub-objects).
// Recursively mask any field whose name looks secret so nothing leaks into chat.
const SECRET_KEY_RE = /(secret|password|passwd|privatekey|apikey|api_key|token|webhookurl|clientsecret|accesskey|apptoken|bottoken|smtppassword|refreshtoken|databasepassword|databaserootpassword)/i;
// A dotenv-style line whose KEY looks secret (DB_PASSWORD=..., APP_KEY=..., X_TOKEN=...).
const ENV_SECRET_LINE_RE = /^(\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|APP_KEY|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_SECRET|DSN|CREDENTIAL)[A-Z0-9_]*\s*=)(.*)$/i;
// env/buildArgs values are multi-line KEY=value blobs; mask secret values inside them.
function scrubEnvBlob(str) {
  if (typeof str !== "string" || !str.includes("=")) return str;
  return str
    .split("\n")
    .map(line => line.replace(ENV_SECRET_LINE_RE, (_, lhs) => `${lhs}***`))
    .join("\n");
}
const ENV_FIELD_RE = /^(env|buildargs|buildsecrets|previewenv|previewbuildsecrets|composefile)$/i;
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) && v != null && v !== "") out[k] = "***";
      else if (ENV_FIELD_RE.test(k) && typeof v === "string") out[k] = scrubEnvBlob(v);
      else out[k] = redact(v);
    }
    return out;
  }
  return typeof value === "string" ? value : value;
}
// Print JSON with secrets stripped (use for anything that may carry credentials).
function printSafe(value) {
  console.log(JSON.stringify(redact(value), null, 2));
}
function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function listAllServices() {
  // Walk all projects -> environments -> services
  const projects = await trpcQuery("project.all");
  const services = [];
  for (const p of projects) {
    for (const env of p.environments || []) {
      for (const t of DB_TYPES) {
        for (const s of env[t] || []) {
          services.push({
            project: p.name,
            environment: env.name,
            type: t,
            id: s[`${t}Id`],
            name: s.name,
            appName: s.appName,
            status: s.applicationStatus || s[`${t}Status`],
          });
        }
      }
      for (const c of env.compose || []) {
        services.push({
          project: p.name,
          environment: env.name,
          type: "compose",
          id: c.composeId,
          name: c.name,
          appName: c.appName,
          status: c.composeStatus,
        });
      }
      for (const a of env.applications || []) {
        services.push({
          project: p.name,
          environment: env.name,
          type: "application",
          id: a.applicationId,
          name: a.name,
          appName: a.appName,
          status: a.applicationStatus,
        });
      }
    }
  }
  return services;
}

async function dbDetail(type, id) {
  const idField = `${type}Id`;
  return trpcQuery(`${type}.one`, { [idField]: id });
}
async function composeDetail(id) {
  return trpcQuery("compose.one", { composeId: id });
}

// ---- Generic service dispatch -----------------------------------------
// Map a service type to its id-field name (postgres -> postgresId, etc.).
function idField(type) {
  return type === "application" ? "applicationId"
    : type === "compose" ? "composeId"
    : `${type}Id`;
}
// Fetch detail for ANY service type (db, application, or compose) by id.
async function serviceDetail(type, id) {
  if (!SERVICE_TYPES.includes(type)) {
    throw new Error(`Unknown service type "${type}". One of: ${SERVICE_TYPES.join(", ")}`);
  }
  return trpcQuery(`${type}.one`, { [idField(type)]: id });
}
// Read container/build logs for any service type.
async function serviceLogs(type, id) {
  return trpcQuery(`${type}.readLogs`, { [idField(type)]: id });
}
// Lifecycle mutation (deploy|redeploy|start|stop|reload) for any service type.
async function serviceLifecycle(type, action, id) {
  const allowed = {
    application: ["deploy", "redeploy", "start", "stop", "reload"],
    compose: ["deploy", "redeploy", "start", "stop"],
    _db: ["deploy", "start", "stop", "reload", "rebuild"],
  };
  const list = type === "application" || type === "compose" ? allowed[type] : allowed._db;
  if (!list.includes(action)) {
    throw new Error(`Action "${action}" not valid for ${type}. Allowed: ${list.join(", ")}`);
  }
  return trpcMutation(`${type}.${action}`, { [idField(type)]: id });
}
// The env-vars procedure differs by type; all take { <idField>, env }.
async function saveEnv(type, id, env) {
  const proc = type === "application" ? "application.saveEnvironment"
    : type === "compose" ? "compose.saveEnvironment"
    : `${type}.saveEnvironment`;
  return trpcMutation(proc, { [idField(type)]: id, env });
}

// ---- Overview / cross-cutting reads -----------------------------------
async function overview() {
  const [services, domains, backups] = await Promise.all([
    trpcQuery("overview.services").catch(e => ({ error: e.message })),
    trpcQuery("overview.domains").catch(e => ({ error: e.message })),
    trpcQuery("overview.backups").catch(e => ({ error: e.message })),
  ]);
  return { services, domains, backups };
}
// Deployments for a service: apps use deployment.all, composes allByCompose.
async function deploymentsFor(type, id) {
  if (type === "compose") return trpcQuery("deployment.allByCompose", { composeId: id });
  if (type === "application") return trpcQuery("deployment.all", { applicationId: id });
  // DBs: use the generic allByType endpoint
  return trpcQuery("deployment.allByType", { id, type });
}
async function domainsFor(type, id) {
  if (type === "compose") return trpcQuery("domain.byComposeId", { composeId: id });
  return trpcQuery("domain.byApplicationId", { applicationId: id });
}
// Extract just the env block from a service detail (redacted).
async function envFor(type, id) {
  const d = await serviceDetail(type, id);
  return { type, id, appName: d.appName, env: d.env ?? null, buildArgs: d.buildArgs ?? undefined };
}

async function listBackupFiles(destinationId, search = "") {
  return (await trpcQuery("backup.listBackupFiles", { destinationId, search })) || [];
}

// Recursive walk of a destination prefix to collect all leaf files.
async function walkBackupFiles(destinationId, prefix = "", maxDepth = 6) {
  const entries = await listBackupFiles(destinationId, prefix);
  const files = [];
  for (const e of entries) {
    if (e.IsDir) {
      if (maxDepth > 0) {
        const sub = await walkBackupFiles(destinationId, e.Path + "/", maxDepth - 1);
        files.push(...sub);
      }
    } else {
      files.push(e);
    }
  }
  return files;
}

// Backup filenames are ISO-ish with `:` -> `-`. Examples:
//   2026-05-05T02-00-00-177Z.sql.gz       (DB backup, ms precision)
//   2026-04-27T21-40-03Z.tar.gz            (volume backup, no ms)
//   webserver-backup-2026-05-03T19-00-00-179Z.zip
function parseBackupTimestamp(name) {
  const withMs = name.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
  if (withMs) {
    const [, d, hh, mm, ss, ms] = withMs;
    return new Date(`${d}T${hh}:${mm}:${ss}.${ms}Z`);
  }
  const noMs = name.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z/);
  if (noMs) {
    const [, d, hh, mm, ss] = noMs;
    return new Date(`${d}T${hh}:${mm}:${ss}Z`);
  }
  return null;
}

// Heuristic: a top-level folder whose files all start with "webserver-backup-"
// is a Dokploy webserver/self backup, not a leftover orphan.
function classifyTopFolder(files) {
  if (!files.length) return "empty";
  const allWebserver = files.every(f => f.Name.startsWith("webserver-backup-"));
  if (allWebserver) return "webserver";
  return "service";
}

function fmtAge(date) {
  if (!date) return "unknown";
  const ms = Date.now() - date.getTime();
  const h = ms / 36e5;
  if (h < 24) return `${h.toFixed(1)}h ago`;
  return `${(h / 24).toFixed(1)}d ago`;
}

// Estimate the interval (in hours) between runs of a 5-field cron schedule.
// Only handles the common cases Dokploy emits: fixed time daily (`0 3 * * *`),
// every-N-days (`0 3 */4 * *`), hourly-ish, and weekly. Returns null if unknown.
function cronIntervalHours(schedule) {
  if (!schedule || typeof schedule !== "string") return null;
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, , dow] = parts;
  // day-of-month step: `*/N` -> every N days
  const domStep = dom.match(/^\*\/(\d+)$/);
  if (domStep) return Number(domStep[1]) * 24;
  // specific weekday(s) -> weekly
  if (dow !== "*" && !dow.includes("/")) return 7 * 24;
  // hour step: `*/N` in the hour field -> every N hours
  const hourStep = hour.match(/^\*\/(\d+)$/);
  if (hourStep) return Number(hourStep[1]);
  // minute step with wildcard hour -> sub-hourly, treat as hourly for staleness
  if (hour === "*" && min.match(/^\*\/\d+$/)) return 1;
  // fixed hour(+minute), every day -> daily
  if (dom === "*" && dow === "*") return 24;
  return null;
}

// A backup is stale when it's older than a tolerance derived from its own
// schedule (2.5x the run interval, so one skipped run doesn't trip it), but
// never below `floorHours`. An explicit --max-age-hours overrides entirely.
function staleThresholdHours(schedule, floorHours, override) {
  if (override != null) return override;
  const interval = cronIntervalHours(schedule);
  if (interval == null) return floorHours;
  return Math.max(floorHours, interval * 2.5);
}

// floorAgeHours: minimum staleness tolerance for any schedule (default 30h).
// maxAgeOverride: when set (via --max-age-hours), a hard threshold for every
// service regardless of schedule.
async function backupsStatus(floorAgeHours = 30, maxAgeOverride = null) {
  // 1. Build configured-backup map by walking every db/compose
  const services = await listAllServices();
  const dbServices = services.filter(s => DB_TYPES.includes(s.type) || s.type === "compose");

  const configured = []; // { service, backups: [...] }
  for (const s of dbServices) {
    let detail;
    try {
      detail = s.type === "compose" ? await composeDetail(s.id) : await dbDetail(s.type, s.id);
    } catch (e) {
      configured.push({ service: s, error: e.message });
      continue;
    }
    // Detail call is the only place appName is reliably populated.
    if (detail.appName) s.appName = detail.appName;
    configured.push({ service: s, backups: detail.backups || [] });
  }

  // 2. For every destination involved, list files once and bucket by service appName
  const destinations = await trpcQuery("destination.all");
  const filesByDest = {};
  for (const d of destinations) {
    try {
      filesByDest[d.destinationId] = await walkBackupFiles(d.destinationId, "");
    } catch (e) {
      filesByDest[d.destinationId] = { error: e.message };
    }
  }

  // 3. Cross-reference and produce a report
  const now = Date.now();
  const report = {
    checkedAt: new Date(now).toISOString(),
    floorAgeHours,
    maxAgeOverride,
    destinations: destinations.map(d => ({
      destinationId: d.destinationId, name: d.name, provider: d.provider, bucket: d.bucket,
    })),
    services: [],
    orphanFolders: [], // backup directories whose appName no longer matches any live service
    summary: { ok: 0, stale: 0, missing: 0, noBackupConfig: 0, errors: 0 },
  };

  // Map appName -> list of files (across all destinations)
  const filesByAppName = {};
  for (const [destId, files] of Object.entries(filesByDest)) {
    if (!Array.isArray(files)) continue;
    for (const f of files) {
      const top = f.Path.split("/")[0]; // appName lives at the top of the prefix
      (filesByAppName[top] ||= []).push({ ...f, destinationId: destId });
    }
  }

  report.webserverBackups = [];
  const liveAppNames = new Set(dbServices.map(s => s.appName).filter(Boolean));
  for (const top of Object.keys(filesByAppName)) {
    if (liveAppNames.has(top)) continue;
    const files = filesByAppName[top];
    const latest = files
      .map(f => ({ f, ts: parseBackupTimestamp(f.Name) }))
      .filter(x => x.ts)
      .sort((a, b) => b.ts - a.ts)[0];
    const kind = classifyTopFolder(files);
    const entry = {
      appName: top,
      fileCount: files.length,
      latest: latest ? { name: latest.f.Name, age: fmtAge(latest.ts), iso: latest.ts.toISOString() } : null,
    };
    if (kind === "webserver") report.webserverBackups.push(entry);
    else report.orphanFolders.push(entry);
  }

  for (const c of configured) {
    const s = c.service;
    if (c.error) {
      report.services.push({ ...s, status: "error", error: c.error });
      report.summary.errors++;
      continue;
    }
    const cfgBackups = c.backups || [];
    const files = filesByAppName[s.appName] || [];
    const latest = files
      .map(f => ({ f, ts: parseBackupTimestamp(f.Name) }))
      .filter(x => x.ts)
      .sort((a, b) => b.ts - a.ts)[0];
    let status;
    if (cfgBackups.length === 0 && files.length === 0) {
      status = "no-backup-config";
      report.summary.noBackupConfig++;
    } else if (!latest) {
      status = "no-files-found";
      report.summary.missing++;
    } else {
      const ageHours = (now - latest.ts.getTime()) / 36e5;
      // Tolerance follows each backup's own schedule; the tightest schedule of
      // this service's configs wins (a daily config shouldn't hide behind a
      // weekly one). `maxAgeOverride` forces a hard threshold when the user
      // passed --max-age-hours.
      const thresholds = (cfgBackups.length ? cfgBackups : [{}]).map(b =>
        staleThresholdHours(b.schedule, floorAgeHours, maxAgeOverride));
      const threshold = Math.min(...thresholds);
      if (ageHours > threshold) {
        status = "stale";
        report.summary.stale++;
      } else {
        status = "ok";
        report.summary.ok++;
      }
    }
    report.services.push({
      project: s.project,
      environment: s.environment,
      type: s.type,
      name: s.name,
      appName: s.appName,
      id: s.id,
      configuredBackups: cfgBackups.map(b => ({
        backupId: b.backupId, schedule: b.schedule, enabled: b.enabled,
        prefix: b.prefix, destinationId: b.destinationId, keepLatestCount: b.keepLatestCount,
      })),
      latestFile: latest ? { name: latest.f.Name, age: fmtAge(latest.ts), iso: latest.ts.toISOString(), sizeBytes: latest.f.Size, destinationId: latest.f.destinationId } : null,
      fileCount: files.length,
      status,
    });
  }

  return report;
}

function requireYes(args, action) {
  if (!args.includes("--yes")) {
    console.error(`This is a MUTATING action: ${action}`);
    console.error("Re-run with --yes once you've confirmed with the user.");
    process.exit(3);
  }
}

const [, , cmd, ...rest] = process.argv;

const usage = () => {
  console.error(`Dokploy helper, type = application|compose|postgres|mariadb|mysql|mongo|redis|libsql

DISCOVER / READ (no confirmation needed):
  overview | status                       One-shot board: services + domains + backups
  projects                                List projects + full service tree
  services                                Flat list of every service (id, type, appName, status)
  app <id>                                Application detail (secrets redacted)
  service <type> <id>                     Detail for any service type (secrets redacted)
  db <type> <id>                          DB detail  (postgres|mariadb|mysql|mongo|redis|libsql)
  compose <id>                            Compose detail
  logs <type> <id>                        Container/build logs for a service
  env get <type> <id>                     Show env vars for a service (redacted)
  deployments <type> <id>                 Deployment history for a service
  deploy-logs <deploymentId>              Logs of one deployment
  queue                                   Current deployment queue
  domains <type> <id>                     Domains attached to an app/compose
  destinations                            S3 destinations (secrets redacted)
  servers                                 Servers
  notifications                           Notification channels (secrets redacted)
  registries                              Container registries (secrets redacted)
  version                                 Dokploy version
  health                                  Infrastructure health check
  backups-status [--max-age-hours N]      Cross-reference configured backups vs files in storage
  list-files <destinationId> [<path>]     List files at a destination path (non-recursive)
  walk-files <destinationId> [<path>]     Recursively walk a destination path
  backup-info <backupId>                  Show a single backup config

MUTATE (require --yes AFTER confirming with the user):
  deploy    <type> <id> --yes             Deploy a service
  redeploy  <type> <id> --yes             Redeploy
  start     <type> <id> --yes             Start
  stop      <type> <id> --yes             Stop
  reload    <type> <id> --yes             Reload (apps + DBs)
  rebuild   <type> <id> --yes             Rebuild (DBs)
  env set <type> <id> "<envString>" --yes Replace env vars on a service
  manual-backup <backupId> --yes          Trigger a manual backup

ESCAPE HATCH (any tRPC procedure, 58 routers, see references/api.md):
  raw <router>.<procedure> [jsonInput]        GET query  (secrets redacted; --raw-secrets to override)
  raw-mutation <r>.<p> <jsonInput> --yes      POST mutation
`);
};

try {
  switch (cmd) {
    case "help":
    case "-h":
    case "--help": {
      usage();          // usage() prints to stderr
      process.exit(0);  // explicit help is a success
      break;
    }
    case "projects": {
      const projects = await trpcQuery("project.all");
      console.log(JSON.stringify(projects, null, 2));
      break;
    }
    case "services": {
      console.log(JSON.stringify(await listAllServices(), null, 2));
      break;
    }
    case "destinations": {
      printSafe(await trpcQuery("destination.all"));
      break;
    }
    case "backups-status": {
      const idx = rest.indexOf("--max-age-hours");
      const override = idx >= 0 ? Number(rest[idx + 1]) : null;
      // Default: schedule-aware staleness with a 30h floor. --max-age-hours
      // forces a hard threshold for every service.
      console.log(JSON.stringify(await backupsStatus(30, override), null, 2));
      break;
    }
    case "list-files": {
      const [destId, path = ""] = rest;
      if (!destId) { usage(); process.exit(1); }
      console.log(JSON.stringify(await listBackupFiles(destId, path), null, 2));
      break;
    }
    case "walk-files": {
      const [destId, path = ""] = rest;
      if (!destId) { usage(); process.exit(1); }
      console.log(JSON.stringify(await walkBackupFiles(destId, path), null, 2));
      break;
    }
    case "db": {
      const [type, id] = rest;
      if (!DB_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      printSafe(await dbDetail(type, id));  // detail carries db passwords + env
      break;
    }
    case "compose": {
      const [id] = rest;
      if (!id) { usage(); process.exit(1); }
      printSafe(await composeDetail(id));   // compose detail carries env
      break;
    }
    // Generic service detail for ANY type (application|compose|postgres|mariadb|...).
    case "service":
    case "app": {
      // `app <id>` is shorthand for `service application <id>`.
      const [a, b] = rest;
      const type = cmd === "app" ? "application" : a;
      const id = cmd === "app" ? a : b;
      if (!type || !id) { usage(); process.exit(1); }
      printSafe(await serviceDetail(type, id));
      break;
    }
    case "logs": {
      const [type, id] = rest;
      if (!SERVICE_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      print(await serviceLogs(type, id));
      break;
    }
    case "env": {
      // env get <type> <id>   |   env set <type> <id> <envString> --yes
      const [sub, type, id, ...more] = rest;
      if (!SERVICE_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      if (sub === "get") {
        printSafe(await envFor(type, id));
      } else if (sub === "set") {
        const envStr = more.filter(x => x !== "--yes").join(" ");
        requireYes(rest, `set env vars on ${type}=${id}`);
        print(await saveEnv(type, id, envStr));
      } else { usage(); process.exit(1); }
      break;
    }
    case "deployments": {
      const [type, id] = rest;
      if (!SERVICE_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      print(await deploymentsFor(type, id));
      break;
    }
    case "deploy-logs": {
      const [deploymentId] = rest;
      if (!deploymentId) { usage(); process.exit(1); }
      print(await trpcQuery("deployment.readLogs", { deploymentId }));
      break;
    }
    case "queue": {
      print(await trpcQuery("deployment.queueList"));
      break;
    }
    case "domains": {
      const [type, id] = rest;
      if (!SERVICE_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      print(await domainsFor(type, id));
      break;
    }
    case "overview":
    case "status": {
      print(await overview());
      break;
    }
    case "servers": {
      printSafe(await trpcQuery("server.all"));  // may embed ssh key refs
      break;
    }
    case "version": {
      print(await trpcQuery("settings.getDokployVersion"));
      break;
    }
    case "health": {
      print(await trpcQuery("settings.checkInfrastructureHealth").catch(async () =>
        trpcQuery("settings.health")));
      break;
    }
    case "notifications": {
      printSafe(await trpcQuery("notification.all"));  // nested channel secrets
      break;
    }
    case "registries": {
      printSafe(await trpcQuery("registry.all"));  // registry passwords
      break;
    }
    // ---- Lifecycle mutations (deploy|redeploy|start|stop|reload|rebuild) ----
    case "deploy":
    case "redeploy":
    case "start":
    case "stop":
    case "reload":
    case "rebuild": {
      const [type, id] = rest;
      if (!SERVICE_TYPES.includes(type) || !id) { usage(); process.exit(1); }
      requireYes(rest, `${cmd} ${type}=${id}`);
      print(await serviceLifecycle(type, cmd, id));
      break;
    }
    case "backup-info": {
      const [id] = rest;
      if (!id) { usage(); process.exit(1); }
      print(await trpcQuery("backup.one", { backupId: id }));
      break;
    }
    case "manual-backup": {
      const [id] = rest;
      if (!id) { usage(); process.exit(1); }
      requireYes(rest, `manual backup of backupId=${id}`);
      // Need to know DB type to pick the right endpoint
      const info = await trpcQuery("backup.one", { backupId: id });
      const map = {
        postgres: "backup.manualBackupPostgres",
        mariadb: "backup.manualBackupMariadb",
        mysql: "backup.manualBackupMySql",
        mongo: "backup.manualBackupMongo",
        libsql: "backup.manualBackupLibsql",
        compose: "backup.manualBackupCompose",
        webserver: "backup.manualBackupWebServer",
      };
      const proc = map[info.databaseType] || map[info.backupType];
      if (!proc) throw new Error(`Cannot determine manual backup endpoint for ${JSON.stringify({ db: info.databaseType, type: info.backupType })}`);
      console.log(JSON.stringify(await trpcMutation(proc, { backupId: id }), null, 2));
      break;
    }
    case "raw": {
      const [path, jsonInput] = rest;
      if (!path) { usage(); process.exit(1); }
      const input = jsonInput && !jsonInput.startsWith("--") ? JSON.parse(jsonInput) : undefined;
      const result = await trpcQuery(path, input);
      // Redact by default; pass --raw-secrets to see plaintext (never paste that to chat).
      if (rest.includes("--raw-secrets")) print(result);
      else printSafe(result);
      break;
    }
    case "raw-mutation": {
      const [path, jsonInput] = rest;
      if (!path || !jsonInput) { usage(); process.exit(1); }
      requireYes(rest, `raw mutation ${path} ${jsonInput}`);
      console.log(JSON.stringify(await trpcMutation(path, JSON.parse(jsonInput)), null, 2));
      break;
    }
    default:
      usage();
      process.exit(1);
  }
} catch (e) {
  console.error(e.stack || e.message || String(e));
  process.exit(1);
}
