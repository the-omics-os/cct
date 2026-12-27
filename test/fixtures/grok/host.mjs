// Fake grok host for e2e/grok.test.ts. It is a real process named "grok" (`ps -o comm=`
// reports it like the real binary) that runs CCT's server.ts as an MCP child over stdio,
// exactly as grok does, and can run commands as its own children so a hook or CLI sees
// $PPID == this pid. Commands arrive as JSON lines on stdin; replies leave as JSON lines.
import { spawn } from "node:child_process";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

process.title = process.env.FAKE_HOST_TITLE ?? "grok";
const repo = process.env.CCT_REPO;
let client = null;
let stderrBuf = "";

async function handle(cmd) {
  if (cmd.cmd === "start") {
    const env = { ...process.env, ...(cmd.env ?? {}) };
    for (const key of cmd.unset ?? []) delete env[key];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", `${repo}/node_modules/tsx/dist/loader.mjs`, `${repo}/server.ts`],
      env,
      cwd: cmd.cwd,
      stderr: "pipe",
    });
    transport.stderr?.on("data", (d) => { stderrBuf += d.toString(); });
    client = new Client({ name: "fake-grok", version: "1" });
    await client.connect(transport);
    return { pid: process.pid, instructions: client.getInstructions() ?? "" };
  }
  if (cmd.cmd === "call") {
    const result = await client.callTool({ name: cmd.name, arguments: cmd.args ?? {} });
    return { text: result.content?.map((c) => c.text).join("\n") ?? "" };
  }
  if (cmd.cmd === "stop") {
    await client?.close();
    client = null;
    return { stderr: stderrBuf };
  }
  if (cmd.cmd === "run") {
    return await new Promise((resolve) => {
      const child = spawn(cmd.argv[0], cmd.argv.slice(1), { env: { ...process.env, ...(cmd.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(cmd.input ?? "");
    });
  }
  throw new Error(`unknown command ${cmd.cmd}`);
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  try {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: true, ...(await handle(cmd)) }) + "\n");
  } catch (e) {
    process.stdout.write(JSON.stringify({ id: cmd.id, ok: false, error: String(e?.message ?? e) }) + "\n");
  }
});
process.stdin.on("end", async () => {
  try { await client?.close(); } catch {}
  process.exit(0);
});
