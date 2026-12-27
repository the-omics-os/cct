import { homedir } from "node:os";
import { join } from "node:path";
import { installArgs, nodeCommand } from "../../shared/paths.ts";
import { expandHome, Fail, isOwnedFile, ownedScript, type Edit } from "../files.ts";
import { readJson } from "../json-edit.ts";
import { appendBlock, entries, entry, parseToml, printToml, removeTables, setLine, stringValue, type Table } from "../toml-edit.ts";
import { jsonAt, reportForeign, rowsOf, setJsonHooks, withoutCopies, type Change, type Context, type Notes } from "./common.ts";
import { claudePaths } from "./claude.ts";

export const grokDir = () => process.env.GROK_HOME ?? join(homedir(), ".grok");
export const grokHooksFile = () => join(grokDir(), "hooks", "cct.json");
/** An early prototype wrote a stub here; grok never loaded it. */
const legacyPlugin = () => join(grokDir(), "plugins", "cct.js");

const q = (text: string) => JSON.stringify(text);
const statusScript = (table: Table) => expandHome(stringValue(entry(table, "command")?.value) ?? "").replace(/^(\/bin\/)?bash\s+/, "").replace(/^"|"$/g, "");
const ourStatusLine = (table: Table) => table.name === "ui.status_line" && isOwnedFile(statusScript(table), ["statusline-grok.sh"]);

function hooksEdit(context: Context, notes: Notes): Edit {
  const path = grokHooksFile();
  return {
    path,
    transform(text) {
      if (text === null && !context.install) return null;
      if (text !== null && !text.includes("hook-grok.sh")) {
        if (context.install) throw new Fail(`${path} exists and does not name hook-grok.sh; it was left as it is.`);
        notes.push(`Left ${path}: it does not reference hook-grok.sh`);
        return text;
      }
      const value = readJson(path, text), before = JSON.stringify(value);
      // This file is ours: a hook-grok.sh in a folder that ownership no longer recognises goes too.
      for (const [event, list] of Object.entries<any>(value.hooks ?? {})) {
        value.hooks[event] = list.flatMap((item: any) => {
          const hooks = item.hooks.filter((hook: any) => ownedScript(hook.command) || !/hook-grok\.sh"?$/.test(hook.command ?? ""));
          return hooks.length === item.hooks.length ? [item] : hooks.length ? [{ ...item, hooks }] : [];
        });
        if (!value.hooks[event].length) delete value.hooks[event];
      }
      setJsonHooks(value, context.install ? rowsOf("grok") : [], context.dir);
      if (!context.install && !Object.keys(value).length) return null;
      return JSON.stringify(value) === before ? text : JSON.stringify(value, null, 2) + "\n";
    },
  };
}

function tomlEdit(context: Context, notes: Notes): Edit {
  const path = join(grokDir(), "config.toml");
  const claudeJson = claudePaths(false).json;
  const claude = jsonAt(claudeJson).mcpServers?.cct;
  // Claude is installed first, so in a dry run its entry is not there yet.
  const fromClaude = claude !== undefined || (context.selected.includes("claude") && !context.project);
  return {
    path,
    transform(text) {
      if (!context.install) {
        if (text === null) return null;
        const toml = parseToml(path, text);
        removeTables(toml, (table) => /^mcp_servers\.cct(\.|$)/.test(table.name) || ourStatusLine(table));
        return printToml(toml);
      }
      let out = text ?? "";
      let toml = parseToml(path, out);
      const server = toml.tables.find((t) => t.name === "mcp_servers.cct");
      const own = [`command = ${q(nodeCommand())}`, `args = [${installArgs("server").map(q).join(", ")}]`];
      if (server) {
        const previous = entry(server, "args")?.value ?? "";
        if (!/server\.(ts|js)["']/.test(previous)) reportForeign({ command: stringValue(entry(server, "command")?.value), args: previous }, path, notes);
        for (const line of own) setLine(server, line.slice(0, line.indexOf(" ")), line);
        out = printToml(toml);
      } else if (fromClaude) {
        notes.push(`MCP server 'cct' is loaded from ${claudeJson}; nothing added to ${path}`);
      } else {
        const env = withoutCopies({ CCT_RUNTIME: "grok" }, path, notes);
        out = appendBlock(path, out, ["[mcp_servers.cct]", ...own, `env = { CCT_RUNTIME = ${q(env.CCT_RUNTIME)} }`]);
      }
      // One status line per user: never replace one that is not ours, never add a second.
      toml = parseToml(path, out);
      const status = toml.tables.find(ourStatusLine);
      const command = join(context.dir, "statusline-grok.sh");
      if (status) {
        setLine(status, "command", `command = ${q(command)}`);
        return printToml(toml);
      }
      const inlineUi = entries(toml.tables[0]).some((e) => /^ui(\.|$)/.test(e.key));
      if (/status_line/.test(out) || inlineUi) {
        notes.push(`Left the existing status line in ${path}; to show CCT there, call: bash "${command}" < payload.json`);
        return out;
      }
      return appendBlock(path, out, ["[ui.status_line]", 'type = "command"', `command = ${q(command)}`, "refresh_interval = 2"]);
    },
  };
}

export function grok(context: Context): Change {
  const found: Notes = [];
  const hooks = hooksEdit(context, found);
  const stub: Edit = { path: legacyPlugin(), transform: (text) => (text?.includes("grok-plugin.ts") ? null : text) };
  const edits = [hooks, tomlEdit(context, found), stub];
  const notes = (): Notes => [
    ...new Set(found),
    ...(context.install
      ? ["CCT installed for grok-cli (global). Restart grok sessions to activate.", "Hooks need folder trust: /hooks-trust"]
      : ["CCT uninstalled from grok-cli (global)."]),
  ];
  return { edits, notes, hooks };
}
