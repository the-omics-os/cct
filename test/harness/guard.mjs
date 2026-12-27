// Preloaded into every Node process of a sandbox (NODE_OPTIONS), also into a broker that a session starts by itself:
// it notes the PID, so that close() can find the process, and ends the process when the test is gone.
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { isMainThread } from "node:worker_threads";

const { searchParams } = new URL(import.meta.url);
const root = searchParams.get("root"), owner = Number(searchParams.get("owner"));

if (isMainThread) {
  try { appendFileSync(`${root}/pids`, `${process.pid} ${Math.round(Date.now() - process.uptime() * 1000)} ${basename(process.argv[1] ?? "node")}\n`); } catch { /* The sandbox is gone; the timer ends this process. */ }
  setInterval(() => { try { process.kill(owner, 0); } catch { process.exit(3); } }, 500).unref();

  // `<root>/bin/codex` is Node, because the fake host has that name. As `codex queue ...` it notes its arguments and does what the test says.
  if (basename(process.argv0) === "codex" && basename(process.argv[1] ?? "") === "queue") {
    let mode = "ok";
    try { mode = readFileSync(`${root}/codex-mode`, "utf8").trim(); } catch { /* Not set. */ }
    appendFileSync(`${root}/codex-queue`, JSON.stringify({ mode, argv: process.argv.slice(2) }) + "\n");
    if (mode === "hang") await new Promise(() => setInterval(() => {}, 60_000));
    if (mode === "ok") console.log("Queued.");
    process.exit(mode === "ok" ? 0 : 1);
  }
}
