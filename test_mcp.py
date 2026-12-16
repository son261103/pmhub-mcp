#!/usr/bin/env python3
"""Smoke test for pmhub-mcp: initialize, tools/list, one unauthenticated call.

Exits 0 when the server answers correctly. The pmhub_me call is expected
to report 'not authenticated' when no PMHUB_TOKEN / PMHUB_EMAIL is set;
with credentials set it should return the real user instead.
"""
import json
import subprocess
import sys

MSGS = [
    {"jsonrpc": "2.0", "id": 1, "method": "initialize",
     "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                "clientInfo": {"name": "test", "version": "0"}}},
    {"jsonrpc": "2.0", "method": "notifications/initialized"},
    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
     "params": {"name": "pmhub_me", "arguments": {}}},
]

inp = "\n".join(json.dumps(m) for m in MSGS) + "\n"
proc = subprocess.run(
    [sys.executable, "server.py"], input=inp, capture_output=True,
    text=True, timeout=30, cwd=sys.path[0] or ".",
)
print(proc.stdout)
if proc.returncode != 0:
    print("server exited non-zero:", proc.returncode, proc.stderr, file=sys.stderr)
    sys.exit(1)
out = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
by_id = {m["id"]: m for m in out if "id" in m}
tools = by_id[2]["result"]["tools"]
names = [t["name"] for t in tools]
assert "pmhub_create_task" in names and "pmhub_list_tasks" in names, names
print(f"OK: {len(tools)} tools: {', '.join(names)}")
print("pmhub_me:", by_id[3]["result"]["content"][0]["text"][:300])
