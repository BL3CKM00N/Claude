#!/usr/bin/env python3
"""Cloudflare DNS CLI (stdlib only).

Credentials: env vars CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID, or
~/.claude/credentials/cloudflare (KEY=VALUE lines).
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.cloudflare.com/client/v4"
CRED_FILE = os.path.expanduser("~/.claude/credentials/cloudflare")


def load_creds():
    creds = {}
    if os.path.exists(CRED_FILE):
        with open(CRED_FILE) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    creds[k.strip()] = v.strip().strip('"').strip("'")
    for k in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
        if os.environ.get(k):
            creds[k] = os.environ[k]
    if not creds.get("CLOUDFLARE_API_TOKEN"):
        sys.exit(f"No CLOUDFLARE_API_TOKEN found (env or {CRED_FILE})")
    return creds


CREDS = None


def api(method, path, params=None, body=None, raw=False):
    url = API + path
    if params:
        url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    data = None
    headers = {"Authorization": f"Bearer {CREDS['CLOUDFLARE_API_TOKEN']}"}
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req) as r:
            content = r.read().decode()
    except urllib.error.HTTPError as e:
        content = e.read().decode()
        try:
            errs = json.loads(content).get("errors", [])
            msg = "; ".join(f"[{x.get('code')}] {x.get('message')}" for x in errs) or content
        except ValueError:
            msg = content
        sys.exit(f"Cloudflare API error {e.code} on {method} {path}: {msg}")
    if raw:
        return content
    return json.loads(content)


def paginate(path, params=None):
    params = dict(params or {})
    params.setdefault("per_page", 100)
    page, out = 1, []
    while True:
        params["page"] = page
        res = api("GET", path, params)
        out.extend(res["result"])
        info = res.get("result_info") or {}
        if page >= info.get("total_pages", 1):
            return out
        page += 1


def resolve_zone(zone):
    if len(zone) == 32 and all(c in "0123456789abcdef" for c in zone):
        return zone
    res = api("GET", "/zones", {"name": zone})["result"]
    if not res:
        sys.exit(f"Zone '{zone}' not found (or token lacks access to it)")
    return res[0]["id"]


def fqdn(name, zone_name):
    if name in ("@", "", zone_name):
        return zone_name
    return name if name.endswith("." + zone_name) else f"{name}.{zone_name}"


def zone_name_of(zone_id):
    return api("GET", f"/zones/{zone_id}")["result"]["name"]


def find_records(zone_id, rtype=None, name=None, content=None):
    zname = zone_name_of(zone_id)
    params = {}
    if rtype:
        params["type"] = rtype.upper()
    if name:
        params["name"] = fqdn(name, zname)
    if content:
        params["content"] = content
    return paginate(f"/zones/{zone_id}/dns_records", params)


def print_records(recs, as_json):
    if as_json:
        print(json.dumps(recs, indent=2))
        return
    if not recs:
        print("(no records)")
        return
    rows = [(r["id"], r["type"], r["name"], r["content"],
             "auto" if r["ttl"] == 1 else str(r["ttl"]),
             "on" if r.get("proxied") else "off",
             str(r["priority"]) if r.get("priority") is not None else "") for r in recs]
    hdr = ("ID", "TYPE", "NAME", "CONTENT", "TTL", "PROXY", "PRIO")
    w = [max(len(h), *(len(row[i]) for row in rows)) for i, h in enumerate(hdr)]
    w[3] = min(w[3], 60)
    fmt = "  ".join(f"{{:<{x}}}" for x in w)
    print(fmt.format(*hdr))
    for row in rows:
        row = list(row)
        if len(row[3]) > 60:
            row[3] = row[3][:57] + "..."
        print(fmt.format(*row))


def build_record(a, zname, existing=None):
    rec = {}
    if existing:
        for k in ("type", "name", "content", "ttl", "proxied", "priority", "comment"):
            if k in existing and existing[k] is not None:
                rec[k] = existing[k]
    if getattr(a, "type", None):
        rec["type"] = a.type.upper()
    if getattr(a, "name", None):
        rec["name"] = fqdn(a.name, zname)
    if getattr(a, "content", None) is not None:
        rec["content"] = a.content
    if a.ttl is not None:
        rec["ttl"] = a.ttl
    rec.setdefault("ttl", 1)
    if a.proxied is not None:
        rec["proxied"] = a.proxied == "on"
    if a.priority is not None:
        rec["priority"] = a.priority
    if a.comment is not None:
        rec["comment"] = a.comment
    if rec.get("type") not in ("A", "AAAA", "CNAME"):
        rec.pop("proxied", None)
    return rec


# ---- commands ----

def cmd_verify(a):
    acct = CREDS.get("CLOUDFLARE_ACCOUNT_ID")
    paths = ([f"/accounts/{acct}/tokens/verify"] if acct else []) + ["/user/tokens/verify"]
    for p in paths:
        req = urllib.request.Request(API + p, headers={"Authorization": f"Bearer {CREDS['CLOUDFLARE_API_TOKEN']}"})
        try:
            with urllib.request.urlopen(req) as r:
                res = json.loads(r.read().decode())["result"]
                print(f"Token OK ({p}): status={res.get('status')} id={res.get('id')}"
                      + (f" expires={res['expires_on']}" if res.get("expires_on") else ""))
                return
        except urllib.error.HTTPError:
            continue
    sys.exit("Token verification failed on both account and user endpoints")


def cmd_zones(a):
    zones = paginate("/zones")
    if a.json:
        print(json.dumps(zones, indent=2))
        return
    for z in zones:
        print(f"{z['id']}  {z['name']:<35} {z['status']:<10} plan={z['plan']['name']}")
    if not zones:
        print("(no zones visible to this token)")


def cmd_list(a):
    zid = resolve_zone(a.zone)
    print_records(find_records(zid, a.type, a.name, a.content), a.json)


def cmd_get(a):
    zid = resolve_zone(a.zone)
    print(json.dumps(api("GET", f"/zones/{zid}/dns_records/{a.id}")["result"], indent=2))


def cmd_add(a):
    zid = resolve_zone(a.zone)
    rec = build_record(a, zone_name_of(zid))
    res = api("POST", f"/zones/{zid}/dns_records", body=rec)["result"]
    print("Created:")
    print_records([res], a.json)


def pick_one(zid, a):
    if a.id:
        return api("GET", f"/zones/{zid}/dns_records/{a.id}")["result"]
    if not (a.match_type and a.match_name):
        sys.exit("Specify --id, or both --match-type and --match-name")
    recs = find_records(zid, a.match_type, a.match_name, a.match_content)
    if len(recs) != 1:
        print_records(recs, False)
        sys.exit(f"Expected exactly 1 matching record, found {len(recs)}. Use --id or --match-content.")
    return recs[0]


def cmd_update(a):
    zid = resolve_zone(a.zone)
    existing = pick_one(zid, a)
    rec = build_record(a, zone_name_of(zid), existing)
    res = api("PUT", f"/zones/{zid}/dns_records/{existing['id']}", body=rec)["result"]
    print("Before:")
    print_records([existing], False)
    print("After:")
    print_records([res], a.json)


def cmd_upsert(a):
    zid = resolve_zone(a.zone)
    zname = zone_name_of(zid)
    recs = find_records(zid, a.type, a.name)
    rec = build_record(a, zname)
    if len(recs) > 1:
        print_records(recs, False)
        sys.exit("Multiple records match type+name; use update --id instead")
    if recs:
        res = api("PUT", f"/zones/{zid}/dns_records/{recs[0]['id']}", body=build_record(a, zname, recs[0]))["result"]
        print("Updated:")
    else:
        res = api("POST", f"/zones/{zid}/dns_records", body=rec)["result"]
        print("Created:")
    print_records([res], a.json)


def cmd_delete(a):
    zid = resolve_zone(a.zone)
    rec = pick_one(zid, a)
    if not a.yes:
        print("Would delete:")
        print_records([rec], False)
        print("\nRe-run with --yes to actually delete.")
        return
    api("DELETE", f"/zones/{zid}/dns_records/{rec['id']}")
    print("Deleted:")
    print_records([rec], False)


def cmd_export(a):
    zid = resolve_zone(a.zone)
    out = api("GET", f"/zones/{zid}/dns_records/export", raw=True)
    if a.output:
        with open(a.output, "w") as f:
            f.write(out)
        print(f"Wrote BIND zone file to {a.output}")
    else:
        print(out)


def add_record_opts(p, required):
    p.add_argument("--type", required=required, help="A, AAAA, CNAME, MX, TXT, NS, SRV, CAA, ...")
    p.add_argument("--name", required=required, help="'@' for apex, 'www', or full FQDN")
    p.add_argument("--content", required=required, help="IP, target hostname, or text value")
    p.add_argument("--ttl", type=int, help="seconds; 1 = auto (default)")
    p.add_argument("--proxied", choices=["on", "off"], help="Cloudflare proxy (A/AAAA/CNAME only)")
    p.add_argument("--priority", type=int, help="MX/SRV priority")
    p.add_argument("--comment")


def add_match_opts(p):
    p.add_argument("--id", help="record ID")
    p.add_argument("--match-type")
    p.add_argument("--match-name")
    p.add_argument("--match-content")


def main():
    global CREDS
    ap = argparse.ArgumentParser(description="Manage Cloudflare DNS")
    ap.add_argument("--json", action="store_true", help="JSON output")
    sp = ap.add_subparsers(dest="cmd", required=True)

    sp.add_parser("verify").set_defaults(fn=cmd_verify)
    sp.add_parser("zones").set_defaults(fn=cmd_zones)

    p = sp.add_parser("list"); p.add_argument("zone")
    p.add_argument("--type"); p.add_argument("--name"); p.add_argument("--content")
    p.set_defaults(fn=cmd_list)

    p = sp.add_parser("get"); p.add_argument("zone"); p.add_argument("id"); p.set_defaults(fn=cmd_get)

    p = sp.add_parser("add"); p.add_argument("zone"); add_record_opts(p, True); p.set_defaults(fn=cmd_add)

    p = sp.add_parser("upsert", help="create or update the single record with this type+name")
    p.add_argument("zone"); add_record_opts(p, True); p.set_defaults(fn=cmd_upsert)

    p = sp.add_parser("update"); p.add_argument("zone"); add_match_opts(p); add_record_opts(p, False)
    p.set_defaults(fn=cmd_update)

    p = sp.add_parser("delete"); p.add_argument("zone"); add_match_opts(p)
    p.add_argument("--yes", action="store_true", help="actually delete (default is dry run)")
    p.set_defaults(fn=cmd_delete)

    p = sp.add_parser("export"); p.add_argument("zone"); p.add_argument("-o", "--output")
    p.set_defaults(fn=cmd_export)

    a = ap.parse_args()
    CREDS = load_creds()
    a.fn(a)


if __name__ == "__main__":
    main()
