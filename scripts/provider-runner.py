#!/usr/bin/python3 -I
"""SDK executable shim. Install the provider policy before the real CLI runs."""
import json
import os
import sys

spec = json.loads(os.environ.pop("KAEDE_PROVIDER_SPEC"))
# Some SDKs merge process.env back into their child environment. Retain only
# the selected credentials and the SDK's own launch flags.
keep = set(spec["env"])
for key in tuple(os.environ):
    if key not in keep:
        del os.environ[key]
os.chdir(spec["cwd"])
guard = os.path.join(os.path.dirname(__file__), "restrict-writes.py")
os.execv("/usr/bin/python3", [
    "/usr/bin/python3", "-I", "-S", guard, json.dumps(spec["policy"]),
    *spec["command"], *sys.argv[1:]
])
