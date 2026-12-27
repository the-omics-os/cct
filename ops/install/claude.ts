import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { installArgs, nodeCommand } from "../../shared/paths.ts";
import { readText, type Edit } from "../files.ts";
import { jsonEdit } from "../json-edit.ts";
import { jsonAt, reportForeign, rowsOf, runsServer, setJsonHooks, withoutCopies, type Change, type Context, type Notes } from "./common.ts";
import { grokHooksFile } from "./grok.ts";

export function claudePaths(project: boolean) {
  const base = project ? process.cwd() : homedir();
  return { json: join(base, ".claude.json"), settings: join(base, ".claude", "settings.json") };
}

const STILL_PRESENT = new Set(["cct_check_messages", "cct_send_message"]);

/** Permission rules that name a tool which 0.3.0 replaced. They are only reported. */
function ruleNote(files: readonly string[]): string | undefined {
  const gone = files.some((file) => {
    if (!existsSync(file)) return false;
    const rules = Object.values<any>(jsonAt(file).permissions ?? {}).flatMap((value) => (Array.isArray(value) ? value : []));
    return rules.some((rule) => {
      const tool = /^mcp__cct__(cct_[a-z_]+)/.exec(String(rule))?.[1];
      return tool !== undefined && !STILL_PRESENT.has(tool);
    });
  });
  return gone
    ? "Your permission rules name CCT tools that are gone. Allow mcp__cct__cct_check_messages, mcp__cct__cct_send_message and mcp__cct__cct, so that a woken agent can work while you are away."
    : undefined;
}

export function claude(context: Context): Change {
  const paths = claudePaths(context.project);
  const notes: Notes = [];
  const settings: Edit = jsonEdit(paths.settings, (value) =>
    setJsonHooks(value, context.install ? rowsOf("claude") : [], context.dir));
  const server = jsonEdit(paths.json, (value) => {
    const previous = value.mcpServers?.cct;
    if (!context.install) {
      if (!previous) return;
      delete value.mcpServers.cct;
      if (!Object.keys(value.mcpServers).length) delete value.mcpServers;
      return;
    }
    value.mcpServers = {
      ...value.mcpServers,
      cct: {
        ...(runsServer(previous) ? previous : {}), // for example a time limit that the user set
        type: "stdio",
        command: nodeCommand(),
        args: installArgs("server"),
        env: withoutCopies(previous?.env ?? {}, paths.json, notes),
      },
    };
  });
  if (context.install) {
    reportForeign(jsonAt(paths.json).mcpServers?.cct, paths.json, notes);
    notes.push(ruleNote([...new Set([claudePaths(false).settings, paths.settings])]));
  }
  const grok = readText(grokHooksFile());
  const grokHooks = grok !== null && grok.includes("hook-grok.sh") && !context.selected.includes("grok");
  notes.push(grokHooks && (context.install
    ? "grok hooks are installed, and grok reads the MCP entry of Claude: it would get a new server with an old hook. Run: cct install --grok"
    : `grok hooks remain, and grok loses the CCT entry it reads from ${paths.json}. Run: cct install --grok, or cct uninstall --grok.`));
  const scope = context.project ? "project" : "global";
  notes.push(context.install
    ? `CCT installed for Claude Code (${scope}). Restart sessions to activate.`
    : `CCT uninstalled from Claude Code (${scope}). Restart sessions to deactivate.`);
  return { edits: [server, settings], notes, hooks: settings, settings: paths.settings };
}
