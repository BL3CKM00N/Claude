#!/usr/bin/env node
// GitHub CLI helper. Reads ~/.claude/credentials/github, calls the GitHub REST API.
// Read-only commands by default. Mutating commands (and `api` with a non-GET method)
// require --yes; without it they print what they WOULD do and exit.
//
// Run with no args (or an unknown command) to print the full command list.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const API = "https://api.github.com";

// Credentials: ~/.claude/credentials/github (KEY=VALUE lines), env var overrides.
function loadToken() {
  const file = join(homedir(), ".claude", "credentials", "github");
  const vals = {};
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) vals[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  const token = process.env.GITHUB_TOKEN || vals.GITHUB_TOKEN;
  if (!token) {
    console.error(`Could not load GitHub token: set GITHUB_TOKEN in ${file}`);
    process.exit(2);
  }
  return token;
}

const TOKEN = loadToken();

async function gh(path, { method = "GET", body, accept = "application/vnd.github+json", raw = false } = {}) {
  const url = path.startsWith("http") ? path : `${API}${path.startsWith("/") ? "" : "/"}${path}`;
  const init = {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept,
      "x-github-api-version": "2022-11-28",
      "user-agent": "claude-github-skill",
    },
    signal: AbortSignal.timeout(30000),
  };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 500);
    try { msg = JSON.parse(text).message || msg; } catch {}
    throw new Error(`${method} ${path}: HTTP ${res.status} ${msg}`);
  }
  if (raw) return { text, headers: res.headers };
  return { data: text ? JSON.parse(text) : null, headers: res.headers };
}

// Follow Link: rel="next" up to `max` items.
async function paginate(path, max = 1000) {
  const sep = path.includes("?") ? "&" : "?";
  let next = `${path}${sep}per_page=100`;
  const out = [];
  while (next && out.length < max) {
    const { data, headers } = await gh(next);
    const items = Array.isArray(data) ? data : data.items || data.workflow_runs || data.repositories || [];
    out.push(...items);
    const link = headers.get("link") || "";
    next = link.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }
  return out.slice(0, max);
}

let OWNER_CACHE;
async function me() {
  if (!OWNER_CACHE) OWNER_CACHE = (await gh("/user")).data.login;
  return OWNER_CACHE;
}
// Accept "repo" (defaults to own account) or "owner/repo".
async function repoPath(r) {
  if (!r) die("missing <repo>");
  return r.includes("/") ? r : `${await me()}/${r}`;
}

function die(msg) { console.error(msg); process.exit(1); }
const print = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
const table = (rows) => { for (const r of rows) console.log(r.join("\t")); };
const day = (s) => (s || "").slice(0, 10);

function flag(args, name, def) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function bool(args, name) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

function requireYes(yes, what) {
  if (!yes) {
    console.error(`[dry run] Would: ${what}\nRe-run with --yes after the user confirms.`);
    process.exit(3);
  }
}

const HELP = `GitHub helper. Usage: node github.mjs <command> [args]
<repo> = "name" (your account) or "owner/name".

Read-only:
  whoami                              authenticated user + token scopes/rate limit
  repos [--all] [--owner X] [--sort updated|pushed|full_name] [--limit N]
                                      list repos you can access (default: 50 most recently pushed)
  repo <repo>                         repo detail (JSON)
  tree <repo> [--ref R] [--path P]    file listing (recursive under path)
  file <repo> <path> [--ref R]        print a file's contents
  readme <repo>                       print README
  search-code <query> [--repo R]      code search (scoped to your repos unless --repo)
  branches <repo>
  commits <repo> [--ref R] [--path P] [--limit N]
  commit <repo> <sha>                 commit detail + changed files
  diff <repo> <base>...<head>         compare two refs (unified diff)
  issues <repo> [--state open|closed|all] [--limit N]
  issue <repo> <number>               issue + comments
  prs <repo> [--state open|closed|all] [--limit N]
  pr <repo> <number> [--diff]         PR detail (and diff)
  runs <repo> [--limit N]             GitHub Actions runs
  releases <repo>
  clone <repo> [<dir>]                git clone using the token (token not stored in .git/config)

Mutating (confirm with the user first, then add --yes):
  issue-create <repo> <title> [--body B] --yes
  comment <repo> <number> <body> --yes
  api <METHOD> <path> ['<json>'] --yes      (GET needs no --yes)
  api GET <path>                             raw escape hatch, e.g. api GET /repos/o/r/actions/secrets
`;

async function main() {
  const args = process.argv.slice(2);
  const yes = bool(args, "yes");
  const [cmd, ...rest] = args;

  switch (cmd) {
    case "whoami": {
      const { data, headers } = await gh("/user");
      print({
        login: data.login,
        name: data.name,
        public_repos: data.public_repos,
        private_repos: data.total_private_repos,
        token_scopes: headers.get("x-oauth-scopes") || "(fine-grained token: scopes not listed)",
        token_expires: headers.get("github-authentication-token-expiration") || "unknown",
        rate_remaining: headers.get("x-ratelimit-remaining"),
      });
      return;
    }
    case "repos": {
      const all = bool(rest, "all");
      const owner = flag(rest, "owner");
      const sort = flag(rest, "sort", "pushed");
      const limit = Number(flag(rest, "limit", all ? 1000 : 50));
      const path = owner
        ? `/users/${owner}/repos?sort=${sort}`
        : `/user/repos?sort=${sort}&affiliation=owner,collaborator,organization_member`;
      const repos = await paginate(path, limit);
      table(repos.map((r) => [r.full_name, r.private ? "private" : "public", day(r.pushed_at), r.language || "-", r.description || ""]));
      return;
    }
    case "repo": {
      print((await gh(`/repos/${await repoPath(rest[0])}`)).data);
      return;
    }
    case "tree": {
      const repo = await repoPath(rest[0]);
      let ref = flag(rest, "ref");
      const path = (flag(rest, "path", "") || "").replace(/^\/+|\/+$/g, "");
      if (!ref) ref = (await gh(`/repos/${repo}`)).data.default_branch;
      const { data } = await gh(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
      const items = data.tree.filter((t) => !path || t.path === path || t.path.startsWith(path + "/"));
      table(items.map((t) => [t.type === "tree" ? "dir " : "file", t.path, t.size ?? ""]));
      if (data.truncated) console.error("(tree truncated by GitHub; narrow with --path)");
      return;
    }
    case "file": {
      const ref = flag(rest, "ref");
      const repo = await repoPath(rest[0]);
      if (!rest[1]) die("missing <path>");
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const { text } = await gh(`/repos/${repo}/contents/${rest[1].split("/").map(encodeURIComponent).join("/")}${q}`, { accept: "application/vnd.github.raw+json", raw: true });
      process.stdout.write(text);
      return;
    }
    case "readme": {
      const { text } = await gh(`/repos/${await repoPath(rest[0])}/readme`, { accept: "application/vnd.github.raw+json", raw: true });
      process.stdout.write(text);
      return;
    }
    case "search-code": {
      const repo = flag(rest, "repo");
      const q = rest.join(" ");
      if (!q) die("missing <query>");
      const scope = repo ? `repo:${await repoPath(repo)}` : `user:${await me()}`;
      const { data } = await gh(`/search/code?q=${encodeURIComponent(`${q} ${scope}`)}&per_page=50`);
      table(data.items.map((i) => [i.repository.full_name, i.path]));
      console.error(`(${data.total_count} results)`);
      return;
    }
    case "branches": {
      const b = await paginate(`/repos/${await repoPath(rest[0])}/branches`);
      table(b.map((x) => [x.name, x.commit.sha.slice(0, 7), x.protected ? "protected" : ""]));
      return;
    }
    case "commits": {
      const ref = flag(rest, "ref");
      const path = flag(rest, "path");
      const limit = Number(flag(rest, "limit", 30));
      const qs = new URLSearchParams();
      if (ref) qs.set("sha", ref);
      if (path) qs.set("path", path);
      const c = await paginate(`/repos/${await repoPath(rest[0])}/commits?${qs}`, limit);
      table(c.map((x) => [x.sha.slice(0, 7), day(x.commit.author?.date), x.commit.author?.name, x.commit.message.split("\n")[0]]));
      return;
    }
    case "commit": {
      const { data } = await gh(`/repos/${await repoPath(rest[0])}/commits/${rest[1]}`);
      print({
        sha: data.sha,
        author: data.commit.author,
        message: data.commit.message,
        stats: data.stats,
        files: data.files.map((f) => `${f.status}\t+${f.additions} -${f.deletions}\t${f.filename}`),
      });
      return;
    }
    case "diff": {
      if (!rest[1]?.includes("...")) die("usage: diff <repo> <base>...<head>");
      const { text } = await gh(`/repos/${await repoPath(rest[0])}/compare/${rest[1]}`, { accept: "application/vnd.github.diff", raw: true });
      process.stdout.write(text);
      return;
    }
    case "issues":
    case "prs": {
      const state = flag(rest, "state", "open");
      const limit = Number(flag(rest, "limit", 30));
      const kind = cmd === "prs" ? "pulls" : "issues";
      let items = await paginate(`/repos/${await repoPath(rest[0])}/${kind}?state=${state}`, limit);
      if (kind === "issues") items = items.filter((i) => !i.pull_request);
      table(items.map((i) => [`#${i.number}`, i.state, day(i.updated_at), i.user?.login, i.title]));
      return;
    }
    case "issue": {
      const repo = await repoPath(rest[0]);
      const { data } = await gh(`/repos/${repo}/issues/${rest[1]}`);
      const comments = await paginate(`/repos/${repo}/issues/${rest[1]}/comments`);
      print({
        number: data.number, title: data.title, state: data.state, author: data.user?.login,
        labels: data.labels.map((l) => l.name), body: data.body,
        comments: comments.map((c) => ({ author: c.user?.login, at: c.created_at, body: c.body })),
      });
      return;
    }
    case "pr": {
      const wantDiff = bool(rest, "diff");
      const repo = await repoPath(rest[0]);
      if (wantDiff) {
        const { text } = await gh(`/repos/${repo}/pulls/${rest[1]}`, { accept: "application/vnd.github.diff", raw: true });
        process.stdout.write(text);
        return;
      }
      const { data } = await gh(`/repos/${repo}/pulls/${rest[1]}`);
      print({
        number: data.number, title: data.title, state: data.state, merged: data.merged,
        author: data.user?.login, head: data.head.ref, base: data.base.ref,
        additions: data.additions, deletions: data.deletions, changed_files: data.changed_files,
        body: data.body, url: data.html_url,
      });
      return;
    }
    case "runs": {
      const limit = Number(flag(rest, "limit", 20));
      const runs = await paginate(`/repos/${await repoPath(rest[0])}/actions/runs`, limit);
      table(runs.map((r) => [r.id, r.status, r.conclusion || "-", r.head_branch, day(r.created_at), r.name]));
      return;
    }
    case "releases": {
      const rel = await paginate(`/repos/${await repoPath(rest[0])}/releases`);
      table(rel.map((r) => [r.tag_name, day(r.published_at), r.name || ""]));
      return;
    }
    case "clone": {
      const repo = await repoPath(rest[0]);
      const dir = rest[1] || repo.split("/")[1];
      // Pass the token via an extra header for this one command, so it never lands in .git/config.
      const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
      const r = spawnSync("git", ["-c", `http.https://github.com/.extraheader=${header}`, "clone", `https://github.com/${repo}.git`, dir], { stdio: "inherit" });
      process.exit(r.status ?? 1);
    }
    case "issue-create": {
      const body = flag(rest, "body", "");
      const repo = await repoPath(rest[0]);
      const title = rest.slice(1).join(" ");
      if (!title) die("missing <title>");
      requireYes(yes, `create issue "${title}" in ${repo}`);
      const { data } = await gh(`/repos/${repo}/issues`, { method: "POST", body: { title, body } });
      print(data.html_url);
      return;
    }
    case "comment": {
      const repo = await repoPath(rest[0]);
      const body = rest.slice(2).join(" ");
      if (!rest[1] || !body) die("usage: comment <repo> <number> <body>");
      requireYes(yes, `comment on ${repo}#${rest[1]}`);
      const { data } = await gh(`/repos/${repo}/issues/${rest[1]}/comments`, { method: "POST", body: { body } });
      print(data.html_url);
      return;
    }
    case "api": {
      const [method, path, json] = rest;
      if (!method || !path) die("usage: api <METHOD> <path> ['<json>']");
      const m = method.toUpperCase();
      if (m !== "GET") requireYes(yes, `${m} ${path}${json ? ` with ${json}` : ""}`);
      const { data } = await gh(path, { method: m, body: json });
      print(data);
      return;
    }
    default:
      console.log(HELP);
      if (cmd) process.exit(1);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
