"""What these tests need from the computer: an installed os, the MCP adapter, and an npm cache to stage a copy of it from.

Whatever is missing is named on SKIP lines, and the test ends with exit 2, which test/run.mjs counts as skipped.
"""
import json
import os
from pathlib import Path
import shutil
import sys

ADAPTER = "pi-mcp-adapter@2.33.0"


def installed(stages_adapter=False):
    """Returns node, the program file of os and the index.ts of the adapter. `stages_adapter`: the test runs `npm ci --offline`."""
    missing = []
    node = shutil.which("node")
    if not node:
        missing.append("node is not in PATH")
    os_bin = Path(os.environ.get("CCT_OS_BIN") or shutil.which("os") or "/nowhere").expanduser().resolve()
    if os_bin.name != "cli.js" or not os_bin.with_name("cli-runtime.js").is_file():
        missing.append(f"no installed os: CCT_OS_BIN is {os.environ.get('CCT_OS_BIN') or 'not set'}, and `os` in PATH is {shutil.which('os') or 'not found'}")
    given = os.environ.get("CCT_OS_ADAPTER")
    adapter = Path(given or "/nowhere").expanduser().resolve()
    needed = f"the index.ts of an unpacked {ADAPTER} with its package-lock.json"
    if not given:
        missing.append(f"CCT_OS_ADAPTER is not set: {needed}")
    elif adapter.name != "index.ts" or not adapter.is_file():
        missing.append(f"CCT_OS_ADAPTER is {given}, but must be {needed}")
    else:
        package = json.loads((adapter.parent / "package.json").read_text())
        found = f"{package.get('name')}@{package.get('version')}"
        if found != ADAPTER:
            missing.append(f"CCT_OS_ADAPTER is {found}, but must be {needed}")
        elif stages_adapter or not (adapter.parent / "node_modules").is_dir():
            if not (adapter.parent / "package-lock.json").is_file():
                missing.append(f"no package-lock.json beside {adapter}")
            if not shutil.which("npm") or not (Path.home() / ".npm/_cacache").is_dir():
                missing.append(f"no npm cache with the dependencies of {ADAPTER}: {Path.home() / '.npm/_cacache'} (HOME decides)")
    if missing:
        for reason in missing:
            print("SKIP " + reason, flush=True)
        sys.exit(2)
    return node, os_bin, adapter
