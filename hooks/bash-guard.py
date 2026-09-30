#!/usr/bin/env python3
"""PreToolUse hook: block catastrophic shell commands before they run.

Reads the tool call JSON on stdin. "deny" patterns are refused outright,
"ask" patterns force a confirmation prompt (even in bypass/auto mode).
"""
import json
import re
import sys

# Paths that must never be wiped recursively.
CRITICAL = r"""(?:/|/\*|~|~/|~/\*|\$HOME|\$HOME/|\$HOME/\*|\$\{HOME\}/?\*?|\.|\./|\*|\.\.|\.\./?|/(?:Users|home|System|Library|Applications|bin|sbin|usr|etc|var|private|opt|Volumes|root|boot|dev)/?\*?|/Users/[^/\s'"]+/?\*?)"""

DENY = [
    (rf"""\brm\s+(?:-[a-zA-Z]*\s+|--[a-z-]+\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-\S+\s+)*['"]?{CRITICAL}['"]?(?:\s|$|;|&|\|)""",
     "recursive rm on a root, home, system or wildcard path"),
    (r"--no-preserve-root", "rm --no-preserve-root"),
    (r"\bmkfs(\.\w+)?\b", "formatting a filesystem"),
    (r"\bdiskutil\s+(erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk|apfs\s+delete\w*)", "erasing a disk"),
    (r"\bdd\b[^|;&]*\bof=/dev/", "dd writing to a raw device"),
    (r">\s*/dev/(disk|sd|nvme|rdisk)\w*", "redirecting output onto a raw disk"),
    (r":\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:", "fork bomb"),
    (r"\bchmod\s+(-\w+\s+)*-?R\w*\s+(-\w+\s+)*[0-7]{3,4}\s+/(\s|$)", "recursive chmod on /"),
    (r"\bchown\s+(-\w+\s+)*-?R\w*\s+\S+\s+/(\s|$)", "recursive chown on /"),
    (r"\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b", "piping a download straight into a shell"),
    (r"\bfind\s+/\s+.*-delete\b", "find / -delete"),
    (r"\bcsrutil\s+disable\b", "disabling System Integrity Protection"),
    (r"\bshred\b.*\s/dev/", "shredding a device"),
]

ASK = [
    (r"\bsudo\b", "uses sudo"),
    (r"\bgit\s+push\b.*(\s--force\b|\s-f\b|--force-with-lease)", "force push"),
    (r"\bgit\s+reset\s+--hard\b", "git reset --hard"),
    (r"\bgit\s+clean\s+-\w*f", "git clean -f"),
    (r"\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b", "drops or truncates database objects"),
    (r"\bdocker\s+(system|volume)\s+prune\b", "docker prune"),
    (r"\b(shutdown|reboot|halt)\b", "shutdown or reboot"),
]


def decide(kind, reason):
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": kind,
            "permissionDecisionReason": f"Blocked by bash-guard hook: {reason}",
        }
    }))
    sys.exit(0)


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    cmd = (data.get("tool_input") or {}).get("command") or ""
    if not cmd:
        sys.exit(0)
    for pattern, reason in DENY:
        if re.search(pattern, cmd, re.IGNORECASE if "DROP" in pattern else 0):
            decide("deny", reason)
    for pattern, reason in ASK:
        flags = re.IGNORECASE if "DROP" in pattern else 0
        if re.search(pattern, cmd, flags):
            decide("ask", reason)
    sys.exit(0)


if __name__ == "__main__":
    main()
