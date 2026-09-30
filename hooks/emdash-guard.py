#!/usr/bin/env python3
"""Stop hook: block Claude's reply if its final text contains an em dash."""
import json
import sys

EM_DASH = "—"

try:
    data = json.load(sys.stdin)
except ValueError:
    sys.exit(0)

text = data.get("last_assistant_message")
if not isinstance(text, str):
    text = None
    path = data.get("transcript_path")
    try:
        with open(path) as f:
            lines = f.readlines()
    except (OSError, TypeError):
        sys.exit(0)
    for line in reversed(lines):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if entry.get("type") != "assistant":
            continue
        content = (entry.get("message") or {}).get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            parts = [c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"]
            text = "\n".join(p for p in parts if p) or None
        if text:
            break

if text and EM_DASH in text:
    print(json.dumps({
        "decision": "block",
        "reason": "Your reply contains an em dash (—). The user never wants em dashes. "
                  "Rewrite the full reply without any em dashes, using commas, colons, "
                  "parentheses, periods, or a plain hyphen instead.",
    }))
sys.exit(0)
