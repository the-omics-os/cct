// Stands in for an agent program: it owns the MCP servers and runs hooks, so $PPID, process names, arguments and terminal
// are those of real use. Started through a symlink named claude, codex, os or grok:
//   <root>/bin/claude fakehost.mjs <socket> [arguments that hooks and servers may look for]
// It must not set process.title, which would hide the arguments from ps. The harness talks to it in JSON lines.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import net from "node:net";
import readline from "node:readline";

const socket = net.connect(process.argv[2]);
const say = (message) => { if (socket.writable) socket.write(JSON.stringify(message) + "\n"); };
const servers = new Map(), runs = new Map();
let quitting = false, os;

const act = {
  server({ slot, argv, env, cwd, log }) {
    const err = openSync(log, "a", 0o600);
    const child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: ["pipe", "pipe", err] });
    closeSync(err);
    servers.set(slot, child);
    child.stdin.on("error", () => {});
    readline.createInterface({ input: child.stdout }).on("line", (line) => say({ kind: "rpc", slot, line }));
    child.on("exit", (code, signal) => { if (servers.get(slot) === child) servers.delete(slot); say({ kind: "exit", slot, code, signal }); leave(); });
    say({ kind: "started", slot, pid: child.pid });
  },
  rpc({ slot, line }) { servers.get(slot)?.stdin.write(line + "\n"); },
  eof({ slot }) { servers.get(slot)?.stdin.end(); },
  signal({ slot, signal }) { servers.get(slot)?.kill(signal); },
  // A hook, a waiter or a monitor. `limit`: ms after which the program ends it, as agent programs do.
  run({ id, argv, env, cwd, input, limit }) {
    const child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out = { stdout: "", stderr: "" };
    runs.set(id, child);
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => { out[name] += text; say({ kind: "output", id, name, text }); });
    const timer = limit ? setTimeout(() => child.kill("SIGTERM"), limit) : undefined;
    child.on("error", (error) => { out.stderr += error.message; });
    child.on("close", (code, signal) => { clearTimeout(timer); runs.delete(id); say({ kind: "done", id, code: code ?? -1, signal, ...out }); leave(); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    say({ kind: "running", id, pid: child.pid });
  },
  end({ id, signal }) { runs.get(id)?.kill(signal); },
  async os(message) {
    os ??= await (await import("./os-sim.mjs")).load(message, say);
    if (message.call) os[message.call](message.value);
  },
  // Leaves like a program that the user closes: servers see the end of stdin, waiters get a signal.
  quit() {
    quitting = true;
    os?.shutdown();
    for (const child of servers.values()) child.stdin.end();
    for (const child of runs.values()) child.kill("SIGTERM");
    leave();
  },
};
function leave() { if (quitting && !servers.size && !runs.size) process.exit(0); }

// Without the harness nobody would stop the children: the servers end with their stdin, the rest gets a signal.
function lost() { for (const child of runs.values()) child.kill("SIGTERM"); process.exit(1); }
socket.on("error", lost).on("close", lost);
readline.createInterface({ input: socket }).on("line", async (line) => {
  const message = JSON.parse(line);
  try { await act[message.kind](message); } catch (error) { say({ kind: "broken", error: error.stack ?? String(error) }); }
});
say({ kind: "hello", pid: process.pid });
