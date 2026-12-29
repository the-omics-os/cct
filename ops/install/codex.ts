import { join } from "node:path";
import { CODEX_HOME } from "../../shared/constants.ts";
import { installArgs, nodeCommand, PKG_ROOT } from "../../shared/paths.ts";
import { Fail, ownedScript, type Edit } from "../files.ts";
import {
  addToArray, appendBlock, entries, entry, parseToml, printToml, removeTables, setLine, stringValue, type Table, type Toml,
} from "../toml-edit.ts";
import { DEFAULT_URL, hookCommand, reportForeign, rowsOf, withoutCopies, type Change, type Context, type Notes } from "./common.ts";

export const codexConfig = () => join(CODEX_HOME, "config.toml");

const MARK = "# added by cct";
/** Codex hands only these to the server. `codex queue` finds no chat of a Codex with its own CODEX_HOME without it. */
const ENV_VARS = ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_HOME"];
const q = (text: string) => JSON.stringify(text);
const eventOf = (name: string) => /^hooks\.([^.]+)\.hooks$/.exec(name)?.[1];
const ourHook = (table: Table) => table.array && eventOf(table.name) !== undefined
  && ownedScript(stringValue(entry(table, "command")?.value)) !== undefined;

/** Leaves the hooks alone if ours already equal the rows: Codex asks for approval again after a change. */
function setHooks(path: string, text: string, context: Context): string {
  const toml = parseToml(path, text);
  const present: string[] = [];
  let matcher: string | undefined;
  for (const table of toml.tables) {
    if (/^hooks\.[^.]+$/.test(table.name) && table.array) matcher = stringValue(entry(table, "matcher")?.value);
    else if (ourHook(table)) {
      present.push(JSON.stringify([eventOf(table.name), matcher ?? null, stringValue(entry(table, "command")?.value),
        Number.parseInt(entry(table, "timeout")?.value ?? "", 10)]));
    }
  }
  const rows = context.install ? rowsOf("codex") : [];
  const wanted = rows.map((row) => JSON.stringify([row.event, row.matcher ?? null, hookCommand(context.dir, row), row.timeout]));
  if (JSON.stringify(present.sort()) === JSON.stringify(wanted.sort())) return text;

  // [[hooks.E]] and the [[hooks.E.hooks]] after it are one group: the parent goes with its last child.
  const gone = new Set(toml.tables.filter(ourHook)), missing = [...rows];
  toml.tables.forEach((table, i) => {
    if (!table.array || !/^hooks\.[^.]+$/.test(table.name)) return;
    const children: Table[] = [];
    for (let j = i + 1; toml.tables[j]?.name === `${table.name}.hooks`; j++) children.push(toml.tables[j]);
    if (!children.length || !children.every(ourHook)) return;
    // Codex keeps an approval under the position of the hook. Ours is rewritten where it stands, so that no hook of the user moves.
    const at = children.length === 1 ? missing.findIndex((row) => table.name === `hooks.${row.event}`) : -1;
    if (at < 0) {
      gone.add(table);
      return;
    }
    const [row] = missing.splice(at, 1), old = entry(table, "matcher");
    if (row.matcher !== undefined) setLine(table, "matcher", `matcher = ${q(row.matcher)}`);
    else if (old) table.body.splice(old.start, old.end - old.start);
    setLine(children[0], "command", `command = ${q(hookCommand(context.dir, row))}`);
    setLine(children[0], "timeout", `timeout = ${row.timeout}`);
    gone.delete(children[0]);
  });
  removeTables(toml, (table) => gone.has(table));
  let out = printToml(toml);
  for (const row of missing) {
    out = appendBlock(out, [
      `[[hooks.${row.event}]]`, ...(row.matcher === undefined ? [] : [`matcher = ${q(row.matcher)}`]), "",
      `[[hooks.${row.event}.hooks]]`, 'type = "command"', `command = ${q(hookCommand(context.dir, row))}`, `timeout = ${row.timeout}`,
    ]);
  }
  return out;
}

/** The pairs of an inline table with string values; null if it holds anything else. */
function inlineStrings(value: string): Record<string, string> | null {
  const inner = /^\s*\{(.*)\}\s*(#.*)?$/s.exec(value)?.[1];
  if (inner === undefined) return null;
  const pair = /\s*(?:"([^"]*)"|([A-Za-z0-9_-]+))\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(,|$)/y;
  const found: Record<string, string> = {};
  while (pair.lastIndex < inner.trimEnd().length) {
    const match = pair.exec(inner);
    if (!match) return null;
    found[match[1] ?? match[2]] = stringValue(match[3])!;
  }
  return found;
}

/** Names the runtime in the environment of a server and removes copies of the address and token. */
export function setEnv(toml: Toml, server: Table, path: string, runtime: string, notes: Notes, defaultUrl?: string): void {
  const envTable = toml.tables.find((t) => t.name === "mcp_servers.cct.env");
  if (envTable) {
    const present: Record<string, string> = {};
    for (const name of ["CCT_BROKER", "CCT_TOKEN"]) {
      const value = stringValue(entry(envTable, name)?.value);
      if (value !== undefined) present[name] = value;
    }
    const kept = withoutCopies(present, path, notes, defaultUrl);
    for (const name of Object.keys(present)) {
      const found = entry(envTable, name)!;
      if (!(name in kept)) envTable.body.splice(found.start, found.end - found.start);
    }
    setLine(envTable, "CCT_RUNTIME", `CCT_RUNTIME = ${q(runtime)}`);
    return;
  }
  if (entries(server).some((e) => e.key.startsWith("env."))) {
    throw new Fail(`Cannot edit ${path}: env of [mcp_servers.cct] is written as dotted keys. Nothing changed.`);
  }
  const present = entry(server, "env");
  const values = present ? inlineStrings(present.value) : {};
  if (!values) {
    notes.push(`Left env of [mcp_servers.cct] in ${path}: it holds more than strings.`);
    return;
  }
  const next = { ...withoutCopies(values, path, notes, defaultUrl), CCT_RUNTIME: runtime };
  if (present && JSON.stringify(next) === JSON.stringify(values)) return;
  const pairs = Object.entries(next).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : q(k)} = ${q(v)}`);
  setLine(server, "env", `env = { ${pairs.join(", ")} }`);
}

function setServer(path: string, text: string, notes: Notes): string {
  const named = (toml: Toml) => toml.tables.find((t) => t.name === "mcp_servers.cct");
  let toml = parseToml(path, text);
  if (!named(toml)) toml = parseToml(path, appendBlock(text, ["[mcp_servers.cct]"]));
  else reportForeignToml(named(toml)!, path, notes);
  const server = named(toml)!;
  setLine(server, "command", `command = ${q(nodeCommand())}`);
  setLine(server, "args", `args = [${installArgs("server").map(q).join(", ")}]`);
  setLine(server, "cwd", `cwd = ${q(PKG_ROOT)}`);
  for (const [key, value] of [["startup_timeout_sec", 10], ["tool_timeout_sec", 30]] as const) {
    if (!entry(server, key)) setLine(server, key, `${key} = ${value}`);
  }
  setEnv(toml, server, path, "codex", notes, DEFAULT_URL);
  addToArray(server, "env_vars", ENV_VARS);
  return printToml(toml);
}

function setFeature(path: string, text: string): string {
  const toml = parseToml(path, text);
  const features = toml.tables.find((t) => t.name === "features");
  if (!features) return appendBlock(text, [`[features] ${MARK}`, `codex_hooks = true ${MARK}`]);
  if (entry(features, "codex_hooks")) return text;
  features.body.unshift(`codex_hooks = true ${MARK}`);
  return printToml(toml);
}

/** The same warning as for a JSON entry, for a [mcp_servers.cct] that somebody else wrote. */
export function reportForeignToml(server: Table, path: string, notes: Notes): void {
  const args = entry(server, "args")?.value ?? "";
  if (!/server\.(ts|js)["']/.test(args)) reportForeign({ command: stringValue(entry(server, "command")?.value), args }, path, notes);
}

/** Removes the server, its subtables and the lines that carry our mark. */
function removeServer(path: string, text: string): string {
  const toml: Toml = parseToml(path, text);
  for (const table of toml.tables) table.body = table.body.filter((line) => !(table.name === "features" && line.trimEnd().endsWith(MARK)));
  removeTables(toml, (table) => /^mcp_servers\.cct(\.|$)/.test(table.name)
    || (table.name === "features" && Boolean(table.head?.includes(MARK)) && table.body.every((line) => !line.trim())));
  return printToml(toml);
}

/** Codex asks before it runs a tool that writes, and also approvals of single tools of 0.2.x do not cover the new ones. */
export function approvalNote(server: Table | undefined): string | undefined {
  if (stringValue(server && entry(server, "default_tools_approval_mode")?.value) === "approve") return;
  return 'Codex reads CCT mail without asking; sending needs approval, so policy "never" refuses it. To allow it, set default_tools_approval_mode = "approve" under [mcp_servers.cct].';
}

export function codex(context: Context): Change {
  const path = codexConfig();
  const found: Notes = [];
  let differ = false, approval: string | undefined;
  const config: Edit = {
    path,
    transform(text) {
      if (!context.install) return text === null ? null : setHooks(path, removeServer(path, text), context);
      const base = setFeature(path, setServer(path, text ?? "", found));
      const next = setHooks(path, base, context);
      approval = approvalNote(parseToml(path, base).tables.find((t) => t.name === "mcp_servers.cct"));
      differ = next !== base;
      return next;
    },
  };
  const notes = (hooksChanged: boolean): Notes => context.install
    ? [
      ...new Set(found),
      hooksChanged && "Codex skips new or changed hooks until you approve them. Start Codex, run /hooks and approve the CCT hooks.",
      approval,
      "CCT installed for Codex CLI. Restart Codex sessions to activate.",
    ]
    : ["CCT uninstalled from Codex CLI. Restart Codex sessions to deactivate."];
  return { edits: [config], notes, hooks: config, hooksDiffer: () => differ };
}
