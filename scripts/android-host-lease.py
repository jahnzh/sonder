#!/usr/bin/env python3
"""Use andi-ops' existing advisory lease while the shared lisa build host is busy."""
import importlib.util
import json
import os
import sys

action, holder, *reason_arg = sys.argv[1:]
module_path = os.environ.get("SONDER_ANDI_OPS_MODULE", "/home/jahn/homelab/mcp/andi-ops/server.py")
spec = importlib.util.spec_from_file_location("andi_ops", module_path)
if spec is None or spec.loader is None:
    raise SystemExit("Cannot load andi-ops to coordinate lisa")
andi_ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(andi_ops)
if action == "acquire":
    lisa = andi_ops.tool_fleet_resources()["hosts"]["lisa"]
    print("[android-release] lisa resources:", json.dumps(lisa), flush=True)
    if not lisa.get("reachable") or lisa.get("memory_mib", {}).get("available", 0) < 4096:
        raise SystemExit("lisa is unreachable or has less than 4 GiB available")
    result = andi_ops.tool_advisory_lease({"action": "acquire", "name": "lisa-busy", "holder": holder,
                                           "reason": reason_arg[0] if reason_arg else "Sonder Android release build",
                                           "ttl_minutes": 120})
    if not result.get("acquired"):
        raise SystemExit("lisa is already leased: " + json.dumps(result))
elif action == "release":
    result = andi_ops.tool_advisory_lease({"action": "release", "name": "lisa-busy", "holder": holder})
    if not result.get("released"):
        raise SystemExit("Could not release lisa lease: " + json.dumps(result))
else:
    raise SystemExit("Expected acquire or release")
print("[android-release] lisa lease", action, flush=True)
