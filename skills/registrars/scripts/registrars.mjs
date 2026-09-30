#!/usr/bin/env node
// Runs the read-only `overview` of every registrar skill (transip, epik) and merges the result.
// Read-only. For anything else use the individual skill scripts.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const skills = ["transip", "epik"];
const rows = [];
for (const s of skills) {
  const r = spawnSync("node", [join(homedir(), ".claude", "skills", s, "scripts", `${s}.mjs`), "overview"], { encoding: "utf8" });
  if (r.status !== 0) { rows.push({ registrar: s, error: (r.stderr || "failed").trim().slice(0, 200) }); continue; }
  for (const d of JSON.parse(r.stdout)) {
    rows.push({
      registrar: s,
      domain: (d.name || d.domain).toLowerCase(),
      expires: d.renewalDate || d.expiration_date,
      transferLocked: d.isTransferLocked ?? d.locked,
      autoRenew: d.auto_renew,
      nameservers: d.nameservers || d.name_servers,
    });
  }
}
console.log(JSON.stringify(rows, null, 2));
