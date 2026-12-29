"""What these tests need from the computer: an installed os, the MCP adapter, and an npm cache to stage a copy of it from.

Whatever is missing is named on SKIP lines, and the test ends with exit 2, which test/run.mjs counts as skipped.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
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
        named = os.environ.get("CCT_OS_BIN")
        missing.append(f"CCT_OS_BIN is {named}, but must be the program of an installed os" if named else
                       "no installed os: `os` is not in PATH, and CCT_OS_BIN is not set")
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


def stage(adapter, target, log):
    """A private copy of the adapter with its own dependencies, taken from the npm cache only."""
    shutil.copytree(adapter.parent, target, ignore=shutil.ignore_patterns(
        ".git", "node_modules", ".venv", "__pycache__", ".pytest_cache", "__tests__", "examples", "conformance"))
    npm, cache = shutil.which("npm"), Path.home() / ".npm"
    with log.open("w") as out:
        done = subprocess.run([npm, "ci", "--offline", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"],
                              cwd=target, stdout=out, stderr=subprocess.STDOUT, timeout=90, env={
                                  "PATH": f"{Path(npm).parent}:/usr/bin:/bin", "HOME": str(target.parent),
                                  "NPM_CONFIG_CACHE": str(cache), "NPM_CONFIG_OFFLINE": "true"})
    if done.returncode:
        raise RuntimeError(f"npm ci --offline failed. A dependency of {ADAPTER} is probably missing in {cache}; fill it once with "
                           f"`npm ci` in a copy of {adapter.parent}. See {log}: {log.read_text()[-400:]}")


def slim(root):
    """Leaves the logs and the database of a run and takes away what each run builds again, up to 100 MB."""
    for folder in (root, *(path for path in root.iterdir() if path.is_dir())):
        for name in ("adapter", "adapter-source", "jiti", "node-compile-cache", f"tsx-{os.getuid()}"):
            shutil.rmtree(folder / name, ignore_errors=True)
