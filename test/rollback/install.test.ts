// RB3: `cct uninstall` of 0.3.0, then `install` of 0.2.10, in this order. Claude and Codex are back on the old programs, nothing names
// the new ones, and what the user had stays. Only files in a private HOME are written.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO } from "../compat/helpers.ts";

const OLD = exportRef("v0.2.10"), box = await sandbox();
const path = { PATH: `${join(box.root, "bin")}:/usr/bin:/bin` };   // Neither installer finds an agent program.
const file = (name: string) => join(box.env.HOME, name), read = (name: string) => readFileSync(file(name), "utf8");
for (const folder of [".claude", ".codex"]) mkdirSync(file(folder));
const mine = { matcher: "Bash", hooks: [{ type: "command", command: "bash /my/own-check.sh" }] };
writeFileSync(file(".claude/settings.json"), JSON.stringify({ model: "haiku", hooks: { PreToolUse: [mine] } }));
writeFileSync(file(".claude.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
writeFileSync(file(".codex/config.toml"), 'model = "m"\n');

const run = async (name: string, repo: string, args: string[]) => { const { code, all } = await cct(box, repo, args, path); check(name, code === 0, all); };
await run("install of 0.2.10", OLD, ["install", "--claude"]);
await run("  for Codex", OLD, ["install", "--codex"]);
const settings = JSON.parse(read(".claude/settings.json")), server = JSON.parse(read(".claude.json")).mcpServers.cct;
const events = (toml: string) => [...toml.matchAll(/^\[\[hooks\.(\w+)\.hooks\]\]$/gm)].map((match) => match[1]).sort().join();
const before = events(read(".codex/config.toml"));

await run("install of 0.3.0", REPO, ["install", "--dev", "--claude", "--codex"]);
check("both are on the new programs", [".claude.json", ".claude/settings.json", ".codex/config.toml"].every((name) => read(name).includes(REPO)) && read(".claude/settings.json").includes("wait.sh"));
await run("uninstall of 0.3.0", REPO, ["uninstall", "--claude", "--codex"]);
await run("install of 0.2.10 again", OLD, ["install", "--claude"]);
await run("  for Codex", OLD, ["install", "--codex"]);
const toml = read(".codex/config.toml");
check("nothing names the new programs", ![".claude.json", ".claude/settings.json"].some((name) => read(name).includes(REPO)) && !toml.includes(REPO) && !toml.includes("current/"), toml);
check("Claude: the old server and the old hook, once", JSON.stringify(JSON.parse(read(".claude.json")).mcpServers.cct) === JSON.stringify(server) && read(".claude/settings.json").split("hook.sh").length === 2, read(".claude/settings.json"));
check("  and nothing else is left of the new hooks", JSON.stringify(JSON.parse(read(".claude/settings.json"))) === JSON.stringify(settings), read(".claude/settings.json"));
check("Codex: the old server and the old hooks", toml.includes(join(OLD, "server.ts")) && events(toml) === before && toml.startsWith('model = "m"\n'), toml);
check("other servers stay", JSON.parse(read(".claude.json")).mcpServers.other.command === "x");
await box.close();
finish();
