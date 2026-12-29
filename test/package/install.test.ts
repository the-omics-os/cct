// `cct install` and `uninstall` for Claude, Codex and grok, each in a private HOME. os has its own files.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";
import { box, cli, LOADER, packageCopy, scratch } from "./copy.ts";

const work = scratch("inst");
const a = packageCopy(join(work, "a/node_modules/@omicsos/cct")), b = packageCopy(join(work, "b/node_modules/@omicsos/cct"));
const boxes: { remove(): void }[] = [];
function home() {
  const made = box();
  boxes.push(made);
  const at = (path: string) => join(made.env.HOME, path);
  const write = (path: string, text: string) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text); };
  const read = (path: string) => readFileSync(at(path), "utf8");
  const json = (path: string) => JSON.parse(read(path));
  const backups = (path: string) => readdirSync(dirname(at(path))).filter((name) => name.includes(".cct-") && name.endsWith(".bak"));
  return { ...made, at, write, read, json, backups };
}
const commands = (settings: any) => Object.values<any>(settings.hooks ?? {}).flatMap((list) => list.flatMap((e: any) => e.hooks.map((h: any) => h.command)));

/** claudeWakeInstalled as the server of a session in `cwd` would ask it. */
const wakes = (h: ReturnType<typeof home>, cwd: string) => spawnSync(process.execPath, ["--import", LOADER, "--input-type=module", "-e",
  `import { claudeWakeInstalled } from ${JSON.stringify(join(a, "shared/hook-table.ts"))}; console.log(claudeWakeInstalled(${JSON.stringify(cwd)}));`],
{ env: h.env, encoding: "utf8" }).stdout.trim() === "true";

try {
  // --- a checkout ---
  let h = home();
  let r = cli(REPO, ["install", "--claude"], h.env);
  check("a checkout refuses to install without --dev", r.code === 1 && r.err.includes("This is a git checkout.") && !existsSync(h.at(".claude.json")), r.all);
  r = cli(REPO, ["install", "--claude", "--dev"], h.env);
  check("--dev installs the sources of the checkout", r.code === 0 && h.json(".claude.json").mcpServers.cct.args.at(-1) === join(REPO, "server.ts")
    && commands(h.json(".claude/settings.json")).includes(`/bin/bash "${join(REPO, "hook.sh")}"`), r.all);

  // --- Claude ---
  h = home();
  const foreign = { hooks: { PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: "bash /opt/x/webhook.sh" }] },
    { matcher: "Bash", hooks: [{ type: "command", command: "bash /opt/y/my-hook.sh" }, { type: "command", command: 'bash "/old/cct/hook.sh"' }] },
    { matcher: "", hooks: [{ type: "command", command: "bash /opt/z/hook.sh" }] }] },
    permissions: { allow: ["mcp__cct__cct_whoami"] } };
  const userJson = { numStartups: 3, mcpServers: { other: { command: "x" }, cct: { type: "stdio", command: "npx", args: ["tsx", "/old/cct/server.ts"], timeout: 60000, env: { KEEP: "1", CCT_TOKEN: "s".repeat(20), CCT_BROKER: "http://elsewhere:1" } } } };
  h.write(".claude/settings.json", JSON.stringify(foreign, null, 2) + "\n");
  h.write(".claude.json", JSON.stringify(userJson, null, 2));
  h.write(".cct/config.json", JSON.stringify({ token: "s".repeat(20) }));
  const before = h.read(".claude.json");
  r = cli(a, ["install", "--claude", "--dry-run"], h.env);
  check("--dry-run shows changes with the token hidden and writes nothing", r.code === 0 && r.out.includes("<token>") && !r.out.includes("s".repeat(20))
    && h.read(".claude.json") === before && !existsSync(h.at(".cct/current")) && !existsSync(h.at(".cct/install.json")), r.all);
  r = cli(a, ["install", "--claude"], h.env);
  const server = h.json(".claude.json").mcpServers.cct;
  check("the entry runs the built server with node", r.code === 0 && server.args.join() === join(a, "dist/server.js") && server.command.endsWith("node"), r.all);
  check("a copy of the token goes, a different address stays and is reported", server.env.KEEP === "1" && server.timeout === 60000 && !("CCT_TOKEN" in server.env)
    && server.env.CCT_BROKER === "http://elsewhere:1" && r.out.includes("Kept CCT_BROKER"), r.all);
  check("hook lines name the stable link", readlinkSync(h.at(".cct/current")) === a
    && commands(h.json(".claude/settings.json")).includes(`/bin/bash "${h.at(".cct/current/wait.sh")}" --hook`), r.all);
  const after = commands(h.json(".claude/settings.json"));
  check("only our own hooks are replaced", ["bash /opt/x/webhook.sh", "bash /opt/y/my-hook.sh", "bash /opt/z/hook.sh"].every((c) => after.includes(c))
    && !after.some((c: string) => c.includes("/old/cct/")) && after.length === 3 + 6, after.join("\n"));
  check("the folders for sessions and hook marks exist", existsSync(h.at(".cct/sessions")) && existsSync(h.at(".cct/fired")));
  check("a rule naming a removed tool gets the note", r.out.includes("Your permission rules name CCT tools that are gone."), r.all);
  check("the wake hook of the user scope counts everywhere", wakes(h, "/somewhere/else"));
  const stamp = h.json(".cct/install.json").runtimes.claude.hooks_changed_at;
  const kept = [h.read(".claude.json"), h.read(".claude/settings.json")], count = h.backups(".claude/settings.json").length + h.backups(".claude.json").length;
  cli(a, ["install", "--claude"], h.env);
  check("a second install writes nothing and makes no backup", h.read(".claude.json") === kept[0] && h.read(".claude/settings.json") === kept[1]
    && h.backups(".claude/settings.json").length + h.backups(".claude.json").length === count && h.json(".cct/install.json").runtimes.claude.hooks_changed_at === stamp);
  cli(b, ["install", "--claude"], h.env);
  check("another release moves the link and keeps the hook lines", h.read(".claude/settings.json") === kept[1] && readlinkSync(h.at(".cct/current")) === b
    && h.json(".claude.json").mcpServers.cct.args.join() === join(b, "dist/server.js"));
  const settings = h.json(".claude/settings.json");
  settings.hooks.PostToolUse = [{ hooks: [{ type: "command", command: `/bin/bash "${h.at(".cct/current/hook.sh")}"` }] }];
  h.write(".claude/settings.json", JSON.stringify(settings, null, 2) + "\n");
  cli(b, ["install", "--claude"], h.env);
  check("a row that no release has any more disappears", !h.json(".claude/settings.json").hooks.PostToolUse);
  r = cli(b, ["uninstall", "--claude"], h.env);
  const expected = structuredClone(foreign);
  expected.hooks.PreToolUse[1].hooks.pop();
  check("uninstall gives the foreign hooks back", JSON.stringify(h.json(".claude/settings.json")) === JSON.stringify(expected), h.read(".claude/settings.json"));
  check("uninstall removes only the cct server", JSON.stringify(h.json(".claude.json")) === JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "x" } } }), h.read(".claude.json"));
  check("uninstall forgets the wake hook, and the configuration was backed up", !wakes(h, h.at("any")) && h.backups(".claude.json").length > 0);

  h = home();
  h.write(".cct/install.json", "{");
  r = cli(a, ["install", "--claude"], h.env);
  check("a damaged install.json stops before anything is written", r.code === 1 && r.err.includes("install.json") && !existsSync(h.at(".claude.json")), r.all);

  // --- the wake hook of a project ---
  h = home();
  h.write("proj/sub/x", "");
  const stale = { cct: { command: "npx", args: ["tsx", "/gone/cct/server.ts"] }, mine: { command: "x" } };
  h.write("proj/.claude.json", JSON.stringify({ mcpServers: stale }));
  r = cli(a, ["install", "--claude", "--project"], h.env, h.at("proj"));
  check("--project writes the server into .mcp.json, where Claude looks", h.json("proj/.mcp.json").mcpServers.cct.args.join() === join(a, "dist/server.js") && r.out.includes("asks once"), r.all);
  check("and takes only our entry out of the old place", JSON.stringify(h.json("proj/.claude.json")) === JSON.stringify({ mcpServers: { mine: stale.mine } }));
  check("--project writes beside the project and names the package", wakes(h, h.at("proj/sub")) && !wakes(h, h.at("elsewhere"))
    && commands(h.json("proj/.claude/settings.json")).includes(`/bin/bash "${join(a, "hook.sh")}"`) && !existsSync(h.at(".claude/settings.json")) && !existsSync(h.at(".cct/current")));
  cli(a, ["uninstall", "--claude", "--project"], h.env, h.at("proj"));
  check("uninstall --project takes the server out again", !h.read("proj/.mcp.json").includes("cct"));
  cli(a, ["install", "--claude", "--project"], h.env, h.env.HOME);
  check("--project in the home folder is the same as without it", h.json(".claude.json").mcpServers.cct !== undefined && !existsSync(h.at(".mcp.json")));

  // --- which runtimes a command changes ---
  /** Programs that only have to be found. None of them is started. */
  const withPrograms = (h: ReturnType<typeof home>, ...names: string[]) => {
    h.write("os-package/package.json", JSON.stringify({ name: "@the-omics-os/os", bin: { os: "os" } }));
    for (const name of ["os", ...names]) {
      const file = name === "os" ? "os-package/os" : `bin/${name}`;
      h.write(file, "#!/bin/sh\nexit 88\n");
      chmodSync(h.at(file), 0o755);
    }
    mkdirSync(h.at("bin"), { recursive: true });
    symlinkSync(h.at("os-package/os"), h.at("bin/os"));
    h.env.PATH = `${h.at("bin")}:${dirname(process.execPath)}:/usr/bin:/bin`;
  };
  h = home();
  withPrograms(h, "codex", "grok");
  mkdirSync(h.at(".codex"));
  h.write("proj/x", "");
  const files = [".codex/config.toml", ".grok/hooks/cct.json", ".grok/config.toml", ".claude.json", ".claude/settings.json"];
  const state = () => files.map((file) => (existsSync(h.at(file)) ? h.read(file) : null));
  cli(a, ["install"], h.env);
  const global = state();
  check("without a flag every runtime found is installed", global.every((text) => text !== null));
  r = cli(a, ["install", "--project"], h.env, h.at("proj"));
  check("--project alone installs only Claude", r.code === 0 && existsSync(h.at("proj/.mcp.json")) && JSON.stringify(state()) === JSON.stringify(global) && !r.out.includes("grok"), r.all);
  r = cli(a, ["install", "--project", "--claude", "--codex", "--grok"], h.env, h.at("proj"));
  check("a runtime named with it keeps its global hooks and the stable link", r.code === 0 && JSON.stringify(state()) === JSON.stringify(global), r.all);
  r = cli(a, ["uninstall", "--project"], h.env, h.at("proj"));
  check("uninstall --project alone removes only Claude", r.code === 0 && !h.read("proj/.mcp.json").includes("cct") && JSON.stringify(state()) === JSON.stringify(global) && !r.out.includes("grok"), r.all);

  // --- os in a shell that lacks the variable of its launcher ---
  h = home();
  withPrograms(h);
  h.write(".os/agent/settings.json", '{"extensions":["/mine.ts"]}');
  const launcher = { ...h.env, PI_CODING_AGENT_DIR: h.at(".os/agent") };
  r = cli(a, ["install"], h.env);
  check("install skips os and goes on", r.code === 0 && r.out.includes("os was left as it is.") && r.out.includes("PI_CODING_AGENT_DIR") && existsSync(h.at(".claude.json"))
    && h.read(".os/agent/settings.json") === '{"extensions":["/mine.ts"]}' && !h.json(".cct/install.json").runtimes.os, r.all);
  r = cli(a, ["install", "--os"], h.env);
  check("but not if os is named", r.code === 1 && r.err.includes("PI_CODING_AGENT_DIR"), r.all);
  r = cli(a, ["uninstall", "--dry-run"], h.env);
  check("uninstall skips an os without CCT", r.code === 0 && r.out.includes("os was left as it is."), r.all);
  r = cli(a, ["install"], launcher);
  check("with the variable os is installed too", r.code === 0 && h.json(".os/agent/settings.json").extensions[0] === join(a, "os-extension.ts"), r.all);
  const installed = [h.read(".claude.json"), h.read(".claude/settings.json"), h.read(".os/agent/settings.json")];
  r = cli(a, ["uninstall"], h.env);
  check("uninstall refuses before it changes anything while os uses CCT", r.code === 1 && r.err.includes("PI_CODING_AGENT_DIR")
    && JSON.stringify([h.read(".claude.json"), h.read(".claude/settings.json"), h.read(".os/agent/settings.json")]) === JSON.stringify(installed), r.all);
  r = cli(a, ["uninstall"], launcher);
  check("with the variable everything goes", r.code === 0 && !h.read(".claude.json").includes("cct") && !h.read(".os/agent/settings.json").includes("os-extension"), r.all);

  h = home();
  h.write(".claude.json", '{"big": 12345678901234567890}');
  r = cli(a, ["install", "--claude"], h.env);
  check("a number that cannot be written back stops the install", r.code === 1 && r.err.includes("cannot be written back") && !existsSync(h.at(".claude/settings.json")), r.all);

  // --- Codex ---
  h = home();
  const toml = `# top comment\nmodel = "x"\nnote = """\n[mcp_servers.cct]\n"""\nlist = [\n  [1, 2],\n]\n\n\n[features] # keep this comment\nweb_search = true\n\n# about other\n[mcp_servers.other]\ncommand = "other"\n\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "/opt/x/webhook-codex.sh"\n# trailing comment\n`;
  h.write("real/config.toml", toml);
  mkdirSync(h.at(".codex"), { recursive: true });
  symlinkSync(h.at("real/config.toml"), h.at(".codex/config.toml"));
  r = cli(a, ["install", "--codex"], h.env);
  let text = h.read(".codex/config.toml");
  check("Codex gets the server, the feature and five hooks", r.code === 0 && text.includes(`args = ["${join(a, "dist/server.js")}"]`)
    && text.includes("[features] # keep this comment\ncodex_hooks = true # added by cct") && text.split("/current/hook-codex.sh").length === 6
    && !text.includes("CCT_BROKER") && !text.includes("CCT_CODEX_SESSION_ID"), r.all + text);
  check("Codex hooks need approval, and policy never refuses sending", r.out.includes("run /hooks and approve") && r.out.includes('policy "never"'), r.all);
  r = cli(a, ["install", "--codex"], h.env);
  check("a second install writes nothing", h.read(".codex/config.toml") === text && h.backups("real/config.toml").length === 1 && !r.out.includes("run /hooks"), r.all);
  // Codex and the user add tables behind ours; hooks that are right must not move, or Codex asks again.
  const behind = `${text}\n[hooks.state.x]\ntrusted = true\n`;
  h.write("real/config.toml", behind);
  cli(a, ["install", "--codex"], h.env);
  check("hooks that are right stay where they are", h.read(".codex/config.toml") === behind, h.read(".codex/config.toml"));
  h.write("real/config.toml", text);
  r = cli(b, ["install", "--codex"], h.env);
  const moved = h.read(".codex/config.toml");
  check("an update keeps the hook definitions byte for byte", moved.slice(moved.indexOf("[[hooks.SessionStart]]")) === text.slice(text.indexOf("[[hooks.SessionStart]]"))
    && moved.includes(join(b, "dist/server.js")) && !moved.includes(join(a, "dist")) && !r.out.includes("run /hooks"), moved);
  r = cli(b, ["uninstall", "--codex"], h.env);
  check("install then uninstall is byte identical, through a link", r.code === 0 && h.read(".codex/config.toml") === toml && lstatSync(h.at(".codex/config.toml")).isSymbolicLink(), h.read(".codex/config.toml"));

  h = home();
  const old = `[features]\ncodex_hooks = true\n\n[mcp_servers.cct]\ncommand = "npx"\nargs = ["tsx", "/old/cct/server.ts"]\ncwd = "/old/cct"\nenv = { CCT_RUNTIME = "codex", CCT_BROKER = "http://127.0.0.1:7888", MINE = "1" }\nenv_vars = [\n  "CODEX_THREAD_ID", # thread\n  "MINE",\n]\n\n[mcp_servers.cct.tools]\nx = 1\n\n[[hooks.PreToolUse]]\nmatcher = ".*"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "/old/cct/hook-codex.sh"\ntimeout = 1\n\n[[hooks.UserPromptSubmit]]\n\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "/old/cct/prompt-codex.sh"\ntimeout = 1\n`;
  h.write(".codex/config.toml", old);
  r = cli(a, ["install", "--codex"], h.env);
  text = h.read(".codex/config.toml");
  check("an old installation is replaced, what the user added stays", r.code === 0 && !text.includes("/old/cct") && !text.includes("7888")
    && text.includes('env = { CCT_RUNTIME = "codex", MINE = "1" }') && text.includes('"MINE", "CODEX_SESSION_ID", "CODEX_HOME"\n]') && text.includes("# thread")
    && text.includes("[mcp_servers.cct.tools]") && text.split("[[hooks.PreToolUse]]").length === 2, r.all + text);
  cli(a, ["uninstall", "--codex"], h.env);
  check("uninstall removes the server, its subtables and every hook", !h.read(".codex/config.toml").includes("mcp_servers.cct") && !h.read(".codex/config.toml").includes("hooks."), h.read(".codex/config.toml"));

  // Codex keeps the approval of a hook under its position, so a hook of the user behind ours must not move.
  h = home();
  const group = (command: string, matcher = "") => `[[hooks.PreToolUse]]\n${matcher}\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "${command}"\ntimeout = 1\n\n`;
  const start = `[[hooks.SessionStart]]\nmatcher = "startup|resume"\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "/old/cct/session-start-codex.sh"\ntimeout = 1\n\n`;
  h.write(".codex/config.toml", group("/opt/x/first.sh") + group("/old/cct/hook-codex.sh", 'matcher = "x"\n') + start + group("/opt/x/mine.sh") + group("/older/cct/hook-codex.sh"));
  r = cli(a, ["install", "--codex"], h.env);
  text = h.read(".codex/config.toml");
  const inOrder = [...text.matchAll(/^command = "(.*hook-codex\.sh.*|\/opt.*)"$/gm)].map((match) => match[1].includes("/opt/") ? match[1] : "ours");
  check("an update writes our Codex hook where the old one stood", r.code === 0 && inOrder.slice(0, 4).join() === "/opt/x/first.sh,ours,ours,/opt/x/mine.sh"
    && text.includes('[[hooks.PreToolUse]]\nmatcher = ".*"\n') && !text.includes("/old") && !text.includes("startup|resume") && text.split("[[hooks.PreToolUse]]").length === 4
    && text.split("/current/hook-codex.sh").length === 6 && !text.includes("timeout = 1\n\n[[hooks.SessionStart"), r.all + text);
  cli(a, ["install", "--codex"], h.env);
  check("and the next install writes nothing", h.read(".codex/config.toml") === text);

  // Everything of the user around and between our tables, with both kinds of line ends.
  const user = `[features]\ncodex_hooks = true # mine\n\n# server\n\n# two folders\n[projects."/w/c#/[slug]"]\ntrust_level = "trusted"\n\n# not ours\n[mcp_servers."cct.dev"]\ncommand = "d" # it's\n`;
  const ours = `[mcp_servers.cct] # ours\ncommand = "npx" # note\nargs = ["tsx", "/old/cct/server.ts"]\nenv_vars = [\n  "MINE", # not "CODEX_SESSION_ID"\n]\n\n`;
  const hook = `\n[[hooks.Stop]]\n\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "/old dir/cct/hook-codex.sh"\n`;
  for (const [name, end] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
    h = home();
    const lines = (part: string) => part.replaceAll("\n", end);
    h.write(".codex/config.toml", lines(user.replace("# two folders", `${ours}# two folders`) + hook));
    r = cli(a, ["install", "--codex"], h.env);
    text = h.read(".codex/config.toml");
    const count = (part: string) => text.split(part).length - 1;
    check(`${name}: install changes keys in place and adds none twice`, r.code === 0 && count("codex_hooks") === 1 && count("command = \"npx\"") === 0
      && count("# note") === 1 && count("env_vars") === 1 && count('"CODEX_SESSION_ID"') === 2 && count("/old") === 0, r.all + text);
    cli(a, ["install", "--codex"], h.env);
    check(`${name}: a second install writes nothing`, h.read(".codex/config.toml") === text);
    cli(a, ["uninstall", "--codex"], h.env);
    check(`${name}: uninstall leaves every table and comment of the user`, h.read(".codex/config.toml") === lines(user), JSON.stringify(h.read(".codex/config.toml")));
  }

  h = home();
  h.write(".codex/config.toml", '[mcp_servers.cct.env]\nMINE = "1"\n');
  cli(a, ["install", "--codex"], h.env);
  text = h.read(".codex/config.toml");
  check("an env table without its server is used, not defined twice", text.startsWith('[mcp_servers.cct.env]\nMINE = "1"\nCCT_RUNTIME = "codex"\n') && !text.includes("env = "), text);

  h = home();
  h.write(".codex/config.toml", 'x = """\n');
  h.write(".claude/settings.json", '{\r\n\t"a": 1\r\n}');
  r = cli(a, ["install", "--codex", "--grok", "--claude"], h.env);
  check("a broken file stops only its runtime", r.code === 1 && r.err.includes("config.toml") && existsSync(h.at(".grok/hooks/cct.json")) && !h.json(".cct/install.json").runtimes.codex, r.all);
  text = h.read(".claude/settings.json");
  check("JSON keeps its indent and line ends", text.startsWith('{\r\n\t"a": 1,\r\n\t"hooks"') && !/[^\r]\n/.test(text) && text.endsWith("}"), JSON.stringify(text.slice(0, 80)));

  for (const [name, bad] of [["a dotted key", 'mcp_servers.cct.command = "x"\n'], ["an inline table", "features = { a = 1 }\n"], ["an open string", 'x = """\n'],
    ["dotted env keys", '[mcp_servers.cct]\nenv.A = "1"\n'], ["a header it cannot read", "[a b]\n"]]) {
    h = home();
    h.write(".codex/config.toml", bad);
    r = cli(a, ["install", "--codex"], h.env);
    check(`Codex refuses ${name} and changes nothing`, r.code === 1 && r.err.includes("Nothing changed") && h.read(".codex/config.toml") === bad, r.all);
  }

  // --- grok ---
  h = home();
  h.write(".grok/hooks/cct.json", JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: 'bash "/gone/elsewhere/hook-grok.sh"', timeout: 3 }] }] } }));
  r = cli(a, ["install", "--grok"], h.env);
  const hooks = commands(h.json(".grok/hooks/cct.json"));
  check("grok gets the two rows in place of the old hook", r.code === 0 && hooks.length === 2 && hooks.every((c: string) => c === `/bin/bash "${h.at(".cct/current/hook-grok.sh")}"`), r.all + hooks.join());
  text = h.read(".grok/config.toml");
  check("grok without a Claude entry gets its own, and a status line", text.includes('env = { CCT_RUNTIME = "grok" }') && text.includes(`command = "${h.at(".cct/current/statusline-grok.sh")}"`), text);
  r = cli(a, ["install", "--claude"], h.env);
  check("Claude alone beside grok hooks warns", r.out.includes("cct install --grok"), r.all);
  r = cli(a, ["uninstall", "--claude"], h.env);
  check("Claude uninstall warns that grok loses the entry", r.out.includes("grok hooks remain"), r.all);
  h.write(".cct/config.json", JSON.stringify({ broker: "http://10.0.0.1:1", token: "s".repeat(20) }));
  h.write(".grok/config.toml", text.replace('env = {', `env = { CCT_BROKER = "http://10.0.0.1:1", CCT_TOKEN = "${"s".repeat(20)}",`));
  cli(a, ["install", "--grok"], h.env);
  check("copies of the address and token leave the grok entry too", h.read(".grok/config.toml") === text, h.read(".grok/config.toml"));
  cli(a, ["uninstall", "--grok"], h.env);
  check("grok uninstall removes its hooks and sections", !existsSync(h.at(".grok/hooks/cct.json")) && h.read(".grok/config.toml").trim() === "", h.read(".grok/config.toml"));
  // One status line per user: a line of the user stays, and ours is not added beside it.
  for (const [how, status] of [["a status line table", '[ui.status_line]\ntype = "command"\ncommand = "/home/x/mine.sh"\nrefresh_interval = 9\n'],
    ["a status line under [ui]", '[ui]\nstatus_line = { type = "command", command = "/home/x/mine.sh" }\n']]) {
    const mine = home();
    mine.write(".grok/config.toml", status);
    const installed = cli(a, ["install", "--grok"], mine.env);
    const after = mine.read(".grok/config.toml");
    check(`grok install leaves ${how} of the user alone`, installed.code === 0 && after.startsWith(status) && !after.includes("statusline-grok.sh")
      && installed.out.includes("Left the existing status line"), installed.all + after);
    cli(a, ["uninstall", "--grok"], mine.env);
    check(`grok uninstall leaves ${how} of the user alone`, mine.read(".grok/config.toml") === status, mine.read(".grok/config.toml"));
  }
  h.write(".grok/hooks/cct.json", '{"mine": 1}');
  r = cli(a, ["install", "--grok"], h.env);
  check("a hooks file that is not ours is not overwritten", r.code === 1 && h.read(".grok/hooks/cct.json") === '{"mine": 1}', r.all);

  // --- config ---
  h = home();
  r = cli(a, ["config", "set", "broker", "http://8.8.8.8:7888"], h.env);
  const warned = cli(a, ["config", "set", "token", "k".repeat(20)], h.env);
  check("config warns about a token over public http and masks it", warned.out.includes("crosses the network unencrypted") && !warned.all.includes("k".repeat(20))
    && (lstatSync(h.at(".cct/config.json")).mode & 0o777) === 0o600 && (lstatSync(h.at(".cct")).mode & 0o777) === 0o700, r.all + warned.all);
  r = cli(a, ["config"], h.env);
  check("config show names the mode", r.out.includes("Mode: remote") && !r.out.includes("k".repeat(20)), r.all);
  r = cli(a, ["config", "set", "token", "secret"], h.env);
  check("a short token is not shown at all", r.out.includes("Set token = ...") && !r.all.includes("secr"), r.all);
  chmodSync(h.at(".cct/config.json"), 0o644); // as 0.2.x wrote it
  cli(a, ["install", "--claude"], h.env);
  check("install makes a readable config.json private", (lstatSync(h.at(".cct/config.json")).mode & 0o777) === 0o600);
  cli(a, ["config", "set", "strict", "on"], h.env);
  r = cli(a, ["kill"], h.env);
  check("kill refuses when the broker is elsewhere", h.json(".cct/config.json").strict === true && r.code === 1 && r.err.includes("another machine") && r.err.includes("cct config rm broker"), r.all);
  r = cli(a, ["kill"], { ...h.env, CCT_BROKER: "http://10.0.0.1:1" });
  check("and names what to change: the variable", r.code === 1 && r.err.includes("unset CCT_BROKER"), r.all);
  cli(a, ["config", "rm", "broker"], h.env);
  cli(a, ["config", "set", "remote", "true"], h.env);
  r = cli(a, ["start"], h.env);
  check("or the key remote", r.code === 1 && r.err.includes("cct config rm remote") && !r.err.includes("rm broker"), r.all);
} finally {
  for (const made of boxes) made.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
