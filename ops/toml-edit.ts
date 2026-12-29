// The few TOML edits that the installers need. No parser library: the file is split into tables, and every
// byte that is not edited is printed as it was.
import { Fail } from "./files.ts";

export interface Table {
  /** Dotted name without quotes, a dot inside quotes as \0; "" for the part before the first header. */
  name: string;
  array: boolean;
  /** Comments and blank lines above the header. */
  lead: string[];
  head: string | null;
  body: string[];
}
export interface Toml {
  tables: Table[];
  /** Comments and blank lines at the end of the file. */
  tail: string[];
}
export interface Entry {
  key: string;
  /** Lines of the body, end excluded. */
  start: number;
  end: number;
  /** Everything after "=", comments of a multi-line value included. */
  value: string;
}

interface State { quote: string; depth: number }

/** Follows strings and brackets through a line. Returns where its comment starts, or its length. */
function scan(line: string, state: State): number {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state.quote) {
      if (line.startsWith(state.quote, i)) { i += state.quote.length - 1; state.quote = ""; }
      else if (c === "\\" && state.quote[0] === '"') i++;
      continue;
    }
    if (c === "#") return i;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) { state.quote = line.slice(i, i + 3); i += 2; }
    else if (c === '"' || c === "'") state.quote = c;
    else if (c === "[" || c === "{") state.depth++;
    else if (c === "]" || c === "}") state.depth--;
  }
  return line.length;
}

// "s" everywhere: in a CRLF file every line ends with \r, which "." does not match without it.
const KEY = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)`;
const NAME = String.raw`${KEY}(?:\s*\.\s*${KEY})*`;
const HEADER = new RegExp(String.raw`^\s*(\[\[?)\s*(${NAME})\s*\]\]?\s*(?:#.*)?$`, "s");
const ENTRY = new RegExp(String.raw`^\s*(${NAME})\s*=\s*(.*)$`, "s");
const dotted = (name: string) => [...name.matchAll(new RegExp(KEY, "g"))]
  .map(([part]) => (/^["']/.test(part) ? part.slice(1, -1).replaceAll(".", "\0") : part)).join(".");
const blank = (line: string) => /^\s*(#.*)?$/s.test(line);

export function parseToml(path: string, text: string): Toml {
  const refuse = (why: string): never => { throw new Fail(`Cannot edit ${path}: ${why}. Nothing changed.`); };
  const tables: Table[] = [{ name: "", array: false, lead: [], head: null, body: [] }];
  const state: State = { quote: "", depth: 0 };
  for (const line of text.split("\n")) {
    const outside = !state.quote && state.depth === 0;
    const header = outside && HEADER.exec(line);
    // Taken for a part of the table before it, it would be removed together with that table.
    if (outside && !header && /^\s*\[/.test(line)) refuse(`this is no table header: ${line.trim()}`);
    if (header) {
      const previous = tables.at(-1)!, lead: string[] = [];
      while (previous.body.length && blank(previous.body.at(-1)!)) lead.unshift(previous.body.pop()!);
      tables.push({ name: dotted(header[2]), array: header[1] === "[[", lead, head: line, body: [] });
      continue;
    }
    tables.at(-1)!.body.push(line);
    scan(line, state);
    if (state.quote.length === 1) refuse("a string is left open");
  }
  if (state.quote || state.depth) refuse("a string or bracket is left open");
  const last = tables.at(-1)!, tail: string[] = [];
  if (last.head !== null) while (last.body.length && blank(last.body.at(-1)!)) tail.unshift(last.body.pop()!);

  // A table that we edit may also be written as a dotted key or an inline table. We could then define it twice.
  for (const table of tables) {
    for (const { key } of entries(table)) {
      const first = key.split(".")[0];
      if ((table.name === "" && ["mcp_servers", "features", "hooks"].includes(first))
        || (table.name === "mcp_servers" && first === "cct")
        || (table.name === "hooks" && first !== "state")
        || (/^hooks\.[^.]+$/.test(table.name) && first === "hooks")) {
        refuse(`"${key}" is written as a dotted key or inline table`);
      }
    }
  }
  return { tables, tail };
}

export const printToml = ({ tables, tail }: Toml): string =>
  [...tables.flatMap((t) => [...t.lead, ...(t.head === null ? [] : [t.head]), ...t.body]), ...tail].join("\n");

export function entries(table: Table): Entry[] {
  const found: Entry[] = [];
  const state: State = { quote: "", depth: 0 };
  for (let i = 0; i < table.body.length; i++) {
    const match = ENTRY.exec(table.body[i]);
    if (!match) { scan(table.body[i], state); continue; }
    const start = i;
    scan(match[2], state);
    while ((state.quote || state.depth > 0) && i + 1 < table.body.length) scan(table.body[++i], state);
    found.push({ key: dotted(match[1]), start, end: i + 1, value: [match[2], ...table.body.slice(start + 1, i + 1)].join("\n") });
  }
  return found;
}

/** The text of the first string in a value. */
export function stringValue(value: string | undefined): string | undefined {
  const match = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(value ?? "");
  if (!match) return;
  if (match[2] !== undefined) return match[2];
  try { return JSON.parse(`"${match[1]}"`); } catch { return match[1]; }
}

export const entry = (table: Table, key: string) => entries(table).find((e) => e.key === key);

/** Replaces the value of a key, or adds the key at the end of the table. `line` is the whole new "key = value". */
export function setLine(table: Table, key: string, line: string): void {
  const present = entry(table, key);
  if (present) {
    const last = table.body[present.end - 1];
    const comment = present.end - present.start === 1 ? last.slice(scan(last, { quote: "", depth: 0 })) : "";
    table.body.splice(present.start, present.end - present.start, comment ? `${line} ${comment}` : line);
    return;
  }
  let at = table.body.length;
  while (at > 0 && table.body[at - 1].trim() === "") at--;
  table.body.splice(at, 0, line);
}

/** Adds the missing strings to an array, which may span lines and hold comments. */
export function addToArray(table: Table, key: string, wanted: readonly string[]): void {
  const present = entry(table, key);
  if (!present) {
    setLine(table, key, `${key} = [${wanted.map((word) => JSON.stringify(word)).join(", ")}]`);
    return;
  }
  const lines = table.body.slice(present.start, present.end), text = lines.join("\n");
  const following: State = { quote: "", depth: 0 };
  const code = lines.map((line) => line.slice(0, scan(line, following))).join("\n");
  const missing = wanted.filter((word) => !code.includes(JSON.stringify(word)) && !code.includes(`'${word}'`));
  if (!missing.length) return;
  // Find the closing bracket and the last character of code before it.
  const state: State = { quote: "", depth: 0 };
  let offset = 0, last = -1, close = -1;
  for (const line of lines) {
    const end = scan(line, { ...state });
    for (let i = 0; i < end; i++) {
      const before = state.depth;
      const inString = state.quote !== "";
      if (inString) {
        if (line.startsWith(state.quote, i)) { state.quote = ""; last = offset + i; }
        else if (line[i] === "\\" && state.quote === '"') i++;
        continue;
      }
      if (line[i] === '"' || line[i] === "'") state.quote = line[i];
      else if (line[i] === "[" || line[i] === "{") state.depth++;
      else if (line[i] === "]" || line[i] === "}") state.depth--;
      if (before === 1 && state.depth === 0 && close < 0) close = offset + i;
      if (close < 0 && line[i].trim()) last = offset + i;
    }
    offset += line.length + 1;
  }
  if (close < 0) return;
  const separator = text[last] === "[" ? "" : text[last] === "," ? " " : ", ";
  const added = text.slice(0, last + 1) + separator + missing.map((word) => JSON.stringify(word)).join(", ") + text.slice(last + 1);
  table.body.splice(present.start, present.end - present.start, ...added.split("\n"));
}

/** Removes the tables that `owned` picks. Their comments stay, one separating blank line goes. */
export function removeTables(toml: Toml, owned: (table: Table, index: number) => boolean): void {
  const kept: Table[] = [];
  let carried: string[] = [];
  toml.tables.forEach((table, index) => {
    if (table.head !== null && owned(table, index)) {
      const lead = [...table.lead];
      if (lead.at(-1)?.trim() === "") lead.pop();
      carried.push(...lead);
      return;
    }
    table.lead = [...carried, ...table.lead];
    carried = [];
    kept.push(table);
  });
  toml.tables = kept;
  toml.tail = [...carried, ...toml.tail];
}

/** Appends a block of lines that starts with a header. */
export function appendBlock(text: string, block: readonly string[]): string {
  const head = text && !text.endsWith("\n") ? `${text}\n` : text;
  return `${head}${head ? "\n" : ""}${block.join("\n")}\n`;
}
