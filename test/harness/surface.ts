// The same few actions for every version of the tools: 0.2.x has one tool per action (os: `cct` with other field names),
// 0.3.0 has cct_check_messages, cct_send_message and `cct`.
import type { Agent, Fate } from "./sandbox.ts";

export interface Checked {
  text: string;
  /** Numbers n of all `tok-<n>-end` in the text, one entry per occurrence. */
  tokens: number[];
  /** Those of messages that are marked "shown again". */
  markedRepeat: number[];
}
export interface Surface {
  create(a: Agent, pool: string): Promise<string>;
  join(a: Agent, pool: string): Promise<string>;
  /** `ok`: the sender was told that the message is stored. */
  send(a: Agent, to: string, body: string, o?: { urgency?: "now" | "next"; reply_to?: number }): Promise<{ ok: boolean; text: string }>;
  check(a: Agent, fate?: Fate): Promise<Checked>;
  /** Messages of a pool, or without one the direct messages of this agent; "" where a version has no history. */
  history(a: Agent, pool?: string): Promise<Checked>;
}

export const tokens = (text: string): number[] => [...text.matchAll(/tok-(\d+)-end/g)].map((match) => Number(match[1]));

export function read(text: string): Checked {
  // A message begins with a header line; its body lines begin with ">".
  const again = text.split(/^(?=#\d+ )/m).filter((part) => /^#\d+ [^\n]*, shown again$/m.test(part.split("\n", 1)[0]));
  return { text, tokens: tokens(text), markedRepeat: again.flatMap(tokens) };
}

const legacy = (a: Agent) => a.has("cct_whoami");
const done = (text: string) => /^(Sent|DM sent) /.test(text);

export const surface: Surface = {
  create: (a, pool) => legacy(a) ? a.tool("cct_create_pool", { name: pool }) : a.tool("cct", { action: "create", pool }),
  join: (a, pool) => legacy(a) ? a.tool("cct_join_pool", { pool_name: pool }) : a.tool("cct", { action: "join", pool }),
  async send(a, to, message, o = {}) {
    const modern = !!a.tools.find((tool) => tool.name === "cct_send_message")?.inputSchema.properties?.urgency
      || !!a.tools.find((tool) => tool.name === "cct")?.inputSchema.properties?.urgency;
    const fields = { to, message, ...modern ? { ...to.startsWith("@") ? { urgency: "now" } : {}, ...o } : {} };
    const { text, isError } = a.has("cct_send_message") ? await a.toolResult("cct_send_message", fields) : await a.toolResult("cct", { action: "send", ...fields });
    return { ok: !isError && done(text), text };
  },
  async check(a, fate) { return read(await a.tool("cct_check_messages", {}, fate)); },
  async history(a, pool) {
    const known = JSON.stringify(a.tools.find((tool) => tool.name === "cct")?.inputSchema ?? "").includes('"history"');
    return read(known ? await a.tool("cct", { action: "history", ...pool ? { pool } : {} }) : "");
  },
};
