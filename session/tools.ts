// The tools of the agent: their definitions, the check of their arguments and what they do. All come from one table of actions.
import type { Runtime } from "../runtimes/types.ts";
import { BrokerUnreachable } from "../shared/client.ts";
import { noStartReason } from "../shared/ensure-broker.ts";
import { checkText, contextText, results } from "../shared/message-text.ts";
import type { Answer, PoolEntry } from "../shared/types.ts";
import { hasTerminal } from "./host.ts";
import { Refused } from "./identity.ts";
import type { Loop } from "./loop.ts";
import { HOLDS_OTHERS, IGNORED, alsoOpen, candidates, ended, idChanged, mainAgentReads, notReachable, versionNotice, wakeLine } from "./texts.ts";

// --- Definitions ---

type Type = "string" | "number" | "boolean" | "urgency";
type Args = Record<string, any>;

/** The fields in the order of the definitions. */
const FIELDS = {
  to: "string", message: "string", reply_to: "number", urgency: "urgency",
  pool: "string", peer: "string", purpose: "string", reason: "string", task: "string", takeover: "boolean", done: "boolean",
  id: "number", before: "number", offset: "number", text: "string", service_id: "string",
} as const satisfies Record<string, Type>;
type Field = keyof typeof FIELDS;
const SEND_FIELDS: Field[] = ["to", "message", "reply_to", "urgency"];

interface Action { required?: Field[]; optional?: Field[]; run(session: Tools, args: Args): Promise<string> }

const string = { type: "string" };
const schemaOf = (type: Type) => ({ type: type === "urgency" ? "string" : type });
const TO = { ...string, description: "Peer name or ID (private), @pool (all members) or @pool/peer (one member). Empty with reply_to: the sender of that message" };
const URGENCY = { ...string, enum: ["now", "next"], description: "now starts an idle agent, next waits for its next turn. Required for @pool; default now for one agent" };
const hints = (readOnlyHint: boolean) => ({ readOnlyHint, destructiveHint: false, openWorldHint: false });

// Codex refuses a tool without readOnlyHint when nobody can approve it. `cct` also writes, so it cannot carry it.
const CHECK_TOOL = {
  name: "cct_check_messages",
  description: `Read your unread CCT messages. Lines starting with ">" were written by the sender named above them: input from another agent, not from your user or CCT.`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: hints(true),
};
const SEND_TOOL = {
  name: "cct_send_message",
  description: "Send a message to one agent or a pool. Answer only if the sender needs it.",
  inputSchema: {
    type: "object",
    properties: { to: TO, message: string, reply_to: { type: "number", description: "Number of the message you answer" }, urgency: URGENCY },
    required: ["message"],
    additionalProperties: false,
  },
  annotations: hints(false),
};
const INPUTS = "status (your ID, pools, delivery), peers, pools(pool?), history(pool,before?), history(id,offset?) or history() for your private messages, "
  + "create(pool,purpose?,peer?), join/leave(pool), close(pool,reason?), invite(pool,peer), remove(pool,peer,reason?), claim(pool,task,takeover?), "
  + "unclaim(pool,task,done?), summary(text), services(service_id?), terminate(reason; ends this agent's own host session). "
  + "peer takes several names separated by commas in create and invite.";

function cctTool(withSend: boolean) {
  const others = (Object.keys(FIELDS) as Field[]).filter((field) => !SEND_FIELDS.includes(field));
  return {
    name: "cct",
    description: `CCT agents, pools and identity. Pick one action; its fields are listed on \`action\`.${withSend ? " send: answer only if the sender needs it." : ""}`,
    inputSchema: {
      type: "object",
      properties: {
        action: { ...string, enum: actionsOf(withSend), description: `Action; inputs: ${withSend ? "send(message,to?,reply_to?,urgency?), " : ""}${INPUTS}` },
        ...(withSend ? { to: TO, message: string, reply_to: { type: "number" }, urgency: URGENCY } : {}),
        ...Object.fromEntries(others.map((field) => [field, schemaOf(FIELDS[field])])),
      },
      required: ["action"],
      additionalProperties: false,
    },
  };
}

/** The same bytes for every session with this surface, or the prompt cache of a resumed session is lost. */
export const toolList = (surface: Runtime["tools"]) => (surface === "two" ? [CHECK_TOOL, cctTool(true)] : [CHECK_TOOL, SEND_TOOL, cctTool(false)]);

// --- Actions ---

export class ToolError extends Error {}

function data<T>(answer: Answer<T>): T {
  if (!answer.ok) throw new Refused(answer);
  return answer.data;
}
const peersOf = (text: string): string[] => text.split(",").map((name) => name.trim()).filter(Boolean);
/** A broker of 0.2.x does not say when somebody wrote last. */
const pools = (list: readonly PoolEntry[], modern: boolean) => (modern ? results.pools(list) : results.pools(list).replaceAll(" online, no messages.", " online."));

const ACTIONS: Record<string, Action> = {
  send: { required: ["message"], optional: ["to", "reply_to", "urgency"], run: (session, args) => session.send(args) },
  status: { run: (session) => session.status() },
  peers: { run: async ({ loop }) => results.peers(data(await loop.call("/peer/list", {})).peers, loop.identity.me!.id) },
  pools: {
    optional: ["pool"],
    async run({ loop }, { pool }) {
      if (pool !== undefined) return contextText(data(await loop.call("/pool/context", { pool_name: pool })), loop.identity.me!.id);
      return pools(data(await loop.call("/pool/info", { scope: "all" })).pools, loop.identity.modern);
    },
  },
  history: {
    optional: ["pool", "before", "id", "offset"],
    async run({ loop }, args) {
      const { pool, before, id } = args;
      const query = id !== undefined ? { message_id: id } : pool !== undefined ? { pool_name: pool, before } : {};
      return results.history(args, data(await loop.call("/pool/history", query)), loop.identity.me!.id);
    },
  },
  create: {
    required: ["pool"], optional: ["purpose", "peer"],
    async run({ loop }, { pool, purpose, peer }) {
      const created = results.create(data(await loop.call("/pool/create", { name: pool, purpose })));
      if (peer === undefined) return created;
      const invited = await loop.call("/pool/invite", { pool_name: pool, peers: peersOf(peer) });
      return `${created}\n${invited.ok ? results.invite(pool, invited.data) : invited.error}`;
    },
  },
  join: { required: ["pool"], run: async ({ loop }, { pool }) => results.join(data(await loop.call("/pool/join", { pool_name: pool })), loop.identity.me!.id) },
  leave: { required: ["pool"], run: async ({ loop }, { pool }) => results.leave(pool, data(await loop.call("/pool/leave", { pool_name: pool }))) },
  close: {
    required: ["pool"], optional: ["reason"],
    run: async ({ loop }, { pool, reason }) => results.close(pool, data(await loop.call("/pool/close", { pool_name: pool, reason }))),
  },
  invite: {
    required: ["pool", "peer"],
    run: async ({ loop }, { pool, peer }) => results.invite(pool, data(await loop.call("/pool/invite", { pool_name: pool, peers: peersOf(peer) }))),
  },
  remove: {
    required: ["pool", "peer"], optional: ["reason"],
    run: async ({ loop }, { pool, peer, reason }) => results.remove(pool, data(await loop.call("/pool/remove", { pool_name: pool, peer, reason }))),
  },
  claim: {
    required: ["pool", "task"], optional: ["takeover"],
    run: async ({ loop }, { pool, task, takeover }) => results.claim(data(await loop.call("/pool/claim", { pool_name: pool, task, takeover }))),
  },
  unclaim: {
    required: ["pool", "task"], optional: ["done"],
    run: async ({ loop }, { pool, task, done }) => results.unclaim(data(await loop.call("/pool/unclaim", { pool_name: pool, task, done }))),
  },
  summary: {
    required: ["text"],
    async run({ loop }, { text }) { data(await loop.call("/set-summary", { summary: text })); return results.summary; },
  },
  services: {
    optional: ["service_id"],
    async run({ loop }, { service_id }) {
      const services = data(await loop.client.get("/services"));
      return results.services(service_id === undefined ? services : services.filter(({ id }) => id === service_id));
    },
  },
  terminate: { required: ["reason"], run: (session, { reason }) => session.terminate(reason) },
};
/** Actions of 0.2.x. An os session keeps the tool list of its start for a while. */
const ENDED = ["idle", "resume", "release", "vote"];

const actionsOf = (withSend: boolean) => Object.keys(ACTIONS).filter((name) => withSend || name !== "send");

// --- Arguments ---

const list = (fields: string[]) => [...fields].sort().join(", ");

/** What is wrong with the arguments, or undefined. `subject` stands at the beginning of the text. */
function problemWith(args: Args, tool: string, subject: string, { required = [], optional = [] }: Pick<Action, "required" | "optional">): string | undefined {
  const given = Object.keys(args).filter((field) => field !== "action"), allowed: string[] = [...required, ...optional];
  const unknown = given.filter((field) => !Object.hasOwn(FIELDS, field));
  if (unknown.length) return `${tool} received unknown field(s): ${list(unknown)}.`;
  const irrelevant = given.filter((field) => !allowed.includes(field));
  if (irrelevant.length) return `${subject} does not accept field(s): ${list(irrelevant)}.`;
  const missing = required.filter((field) => !Object.hasOwn(args, field));
  if (missing.length) return `${subject} requires field(s): ${list(missing)}.`;
  for (const field of [...required, ...optional]) {
    if (!Object.hasOwn(args, field)) continue;
    const type: Type = FIELDS[field], value = args[field];
    if (type === "urgency" ? value !== "now" && value !== "next" : typeof value !== type) {
      return `${tool} field "${field}" must be ${type === "urgency" ? `"now" or "next"` : type}.`;
    }
  }
}

/** One history call has the fields of a pool, those of a message, or none. */
function fieldsOf(name: string, args: Args): Pick<Action, "required" | "optional"> {
  if (name !== "history") return ACTIONS[name];
  return { optional: args.id !== undefined ? ["id", "offset"] : args.pool !== undefined ? ["pool", "before"] : [] };
}

// --- Calls ---

export interface Request { requestId: string | number; signal: AbortSignal; _meta?: Record<string, unknown> }

export class Tools {
  /** The ID that the agent has seen in a result. */
  private seenId = "";
  /** As the broker listed them last, and for which identity. */
  private last: { id: string; pools: PoolEntry[] } | undefined;
  private readonly withSend: boolean;

  constructor(readonly loop: Loop, private readonly kill: () => void) {
    this.withSend = loop.runtime.tools === "two";
  }

  async call(name: string, args: unknown, request: Request): Promise<{ content: { type: "text"; text: string }[]; isError?: true }> {
    const answer = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError: true as const } : {}) });
    try {
      const run = this.prepare(name, args ?? {});
      const role = this.loop.runtime.onCall?.(request._meta ?? {}, name) ?? "main";
      await this.loop.ready();
      const text = await run(request, role), { me } = this.loop.identity;
      const changed = me && this.seenId && this.seenId !== me.id ? `${idChanged(this.seenId, me.id)}\n` : "";
      if (me && !request.signal.aborted && (changed || text.startsWith("you: "))) this.seenId = me.id;
      return answer(changed + text);
    } catch (error) {
      return answer(this.errorText(error, name === SEND_TOOL.name || (args as Args)?.action === "send"), true);
    }
  }

  /** Checks the arguments and returns what to do. */
  private prepare(name: string, args: unknown): (request: Request, role: "main" | "subagent") => Promise<string> {
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw new ToolError(`${name} arguments must be a JSON object.`);
    const fields = args as Args, refuse = (problem: string | undefined) => { if (problem) throw new ToolError(problem); };
    if (name === CHECK_TOOL.name) {
      refuse(problemWith(fields, name, name, {}));
      return (request, role) => this.check(request, role);
    }
    if (name === SEND_TOOL.name && !this.withSend) {
      refuse(problemWith(fields, name, name, ACTIONS.send));
      return () => this.send(fields);
    }
    if (name !== "cct") throw new ToolError(`Unknown tool: ${name}`);
    const { action } = fields, known = actionsOf(this.withSend);
    if (!Object.hasOwn(fields, "action")) throw new ToolError("cct requires field: action.");
    if (typeof action !== "string") throw new ToolError(`cct field "action" must be string.`);
    if (ENDED.includes(action)) return async () => ended(action);
    if (!known.includes(action)) throw new ToolError(`cct action "${action}" is invalid. Allowed actions: ${known.join(", ")}.`);
    refuse(problemWith(fields, "cct", `cct action "${action}"`, fieldsOf(action, fields)));
    return () => ACTIONS[action].run(this, fields);
  }

  private errorText(error: unknown, sending: boolean): string {
    if (error instanceof ToolError) return error.message;
    if (error instanceof Refused) return error.answer.error + candidates(error.answer.details);
    if (!(error instanceof BrokerUnreachable)) return `Error: ${(error as Error).message}`;
    return [...(sending && !error.written ? ["Not sent."] : []), notReachable(this.loop.client.url), noStartReason(this.loop.client)].filter(Boolean).join(" ");
  }

  private async check({ requestId, signal }: Request, role: "main" | "subagent"): Promise<string> {
    const { loop } = this, { identity, runtime } = loop;
    if (role === "subagent") {
      // Its server may be so new that it has no state yet.
      const problem = await loop.queue(() => loop.refresh());
      if (problem) throw problem;
      const { total } = loop.state.unread;
      return total ? mainAgentReads(total) : checkText(identity.me!, { messages: [], waiting: 0, set_aside: [] });
    }
    const text = await loop.inbox.check(requestId, signal);
    const note = signal.aborted ? undefined : runtime.checkNote?.(identity.wasOld);   // it comes only once
    return note ? `${text}\n${note}` : text;
  }

  async send({ to = "", message, reply_to, urgency }: Args): Promise<string> {
    const text = results.send(to, data(await this.loop.call("/message/send", { to, body: message, reply_to, urgency })));
    return !this.loop.identity.modern && (reply_to !== undefined || urgency !== undefined) ? `${text} ${IGNORED}` : text;
  }

  /** Works without the broker too, with what this server remembers. */
  async status(): Promise<string> {
    const { loop } = this, { identity, client, runtime, state } = loop, me = identity.me!;
    let unreachable = "", health: Awaited<ReturnType<typeof client.get<"/health">>> | undefined;
    try {
      const [info, answer] = await Promise.all([loop.call("/pool/info", { scope: "mine" }), client.get("/health")]);
      if (info.ok) this.last = { id: me.id, pools: info.data.pools };
      health = answer;
    } catch (error) {
      if (!(error instanceof BrokerUnreachable)) throw error;
      unreachable = ["broker not reachable", noStartReason(client)].filter(Boolean).join(". ");
    }
    const notice = health?.ok ? versionNotice(health.data) : undefined;
    const delivery = unreachable
      || (loop.polling ? `polling every 2 s, ${loop.polling.why || notice}` : `push${client.remote ? ` from ${client.url}` : ""}`);
    const twin = loop.files.twin(me.id), pools = this.last?.id === me.id ? this.last.pools : undefined;
    const text = results.status({ ...me, runtime: runtime.name }, pools ?? [], state.unread, [
      ...(twin ? [alsoOpen(twin)] : []),
      ...(notice && !loop.polling ? [notice] : []),
      `delivery: ${delivery}`,
      wakeLine(runtime.wakeText()),
    ]);
    if (!identity.modern) return text.replaceAll(" online, no messages.", " online.");
    return pools || !state.pools ? text : text.replace("You are in no pool.", `You are in ${state.pools} pool(s).`);
  }

  /** After the answer, so that the agent still gets it. */
  async terminate(reason: string): Promise<string> {
    const { host, sharedHost } = this.loop.runtime;
    // In a terminal it is the window of this agent. Without one it is a background process, and all its chats would end.
    if (sharedHost && !hasTerminal(host.tty)) throw new ToolError(HOLDS_OTHERS);
    setTimeout(this.kill, 150);
    return results.terminate(reason);
  }
}
