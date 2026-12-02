#!/usr/bin/env python3
# Debug aid: print the interesting lines of Codex's own log database (logs_*.sqlite) from a kept probe container.
#   docker cp agent-probe-debug-codex:/tmp /tmp/dbg-home && docker cp agent-probe-debug-codex:/var/lib/maude-agent /tmp/dbg-home/state \
#     && python3 infra/agent/probe/codex-logs.py /tmp/dbg-home
# (the sidecar's CODEX_HOME is /var/lib/maude-agent/codex-home; the old place, under the scratch HOME, is searched too)
import glob, re, sqlite3, sys
seen = set()
dbs = glob.glob(f"{sys.argv[1]}/state/codex-home/logs_*.sqlite") + glob.glob(
    f"{sys.argv[1]}/agent-home.*/.config/maude/agents/codex-home/logs_*.sqlite"
)
for db in dbs:
    for lvl, tgt, body in sqlite3.connect(db).execute("select level,target,feedback_log_body from logs order by id"):
        if tgt == "codex_core::config::permissions":
            continue
        b = re.sub(r"app_server\.request\{[^}]*\}:?", "", body or "")
        k = (tgt, b[:90])
        if k in seen:
            continue
        seen.add(k)
        if lvl in ("ERROR", "WARN") or re.search(r"http|provider|auth|error|fail", b, re.I):
            print(lvl, tgt, b[:int(sys.argv[2]) if len(sys.argv) > 2 else 300].replace("\n", " "))
