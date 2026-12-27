// test: cases v0.2.4; v0.2.10
// A session of an old release in a pool with sessions of 0.3.0: what each of them sees of what the other one can do.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { wakes } from "../../shared/message-rules.ts";
import { results } from "../../shared/message-text.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10"), box = await sandbox({ server: OLD });
writeFileSync(join(box.dir, "config.json"), '{"strict": false}');   // As on an upgraded database.
await box.startBroker();
const old = await box.agent("old"), pool_name = "team";
/** A session of 0.3.0, without a server. */
const session = async (name: string) => {
  const { data } = await box.post("/register", { pid: process.pid, pid_start: name, cwd: "/", session_key: name, name, name_is_explicit: true });
  const auth = { peer_id: data.id as string, peer_secret: data.secret as string, pid: process.pid, pid_start: name };
  return { id: data.id as string, name, post: (path: string, body: object = {}) => box.post(path, { ...auth, ...body }), wait: async () => (await box.post("/message/wait", { ...auth, timeout_ms: 0 })).data };
};
type Session = Awaited<ReturnType<typeof session>>;
const inbox = async (peer: Session) => {
  const { messages } = (await peer.post("/message/inbox", { limit: 200, max_bytes: 1e6 })).data;
  await peer.post("/message/read", { message_ids: messages.map(({ message_id }: any) => message_id) });
  return messages as any[];
};
const send = async (from: Session, to: string, body: string, urgency = "next") => (await from.post("/message/send", { to, body, urgency })).data;
const flag = () => { const path = join(box.dir, "flags", `${old.id}.unread`); return existsSync(path) ? readFileSync(path, "utf8") : ""; };
const flagged = (start: string) => until(`the flag file begins with ${start}`, () => flag().startsWith(start), 8_000).then(() => true, () => { console.log(`     ${flag()}`); return false; });
const oldName = /Peer name: (\S+)/.exec(await old.tool("cct_whoami"))![1];
const lead = await session("lead"), dev = await session("dev"), guest = await session("guest");

console.log("--- The old session makes the pool");
{
  await surface.create(old, pool_name);
  const invited = await old.tool("cct_invite_to_pool", { pool_name, peer: "lead" });
  await dev.post("/pool/join", { pool_name });
  check("it invites a new session, which gets the notice", /^Invited /.test(invited) && (await inbox(lead)).some(({ msg_type, body }) => msg_type === "pool_invite" && body === `You were added to pool team by ${oldName}/${old.id}.`), invited);
  const context = (await lead.post("/pool/context", { pool_name })).data;
  check("to the others it is the creator, and whether it can be started is not known", context.members[0].id === old.id && context.members[0].role === "creator" && context.members[0].waker === null, JSON.stringify(context.members));
  await old.tool("cct_send_message", { to: "@team", message: "from the old one" });
  const [message] = await inbox(lead);
  check("its message has a sender name, and no urgency", message.from_name === oldName && message.urgency === null && message.to_id === null && message.body === "from the old one");
  check("so it starts an idle Claude, Codex or grok session, but not os", wakes(message, "claude") && wakes(message, "codex") && wakes(message, "grok") && !wakes(message, "os"));
  await old.tool("cct_send_message", { to: "@team/lead", message: "only for lead" });
  check("one to a single member is seen by that one only", (await inbox(lead))[0].to_you === true && (await inbox(dev)).every(({ body }) => body !== "only for lead") && !JSON.stringify((await dev.post("/pool/history", { pool_name })).data).includes("only for lead"));
  const outside = await old.tool("cct_send_message", { to: "@team/guest", message: "x" });
  check("to somebody outside the pool: refused with both ways out", outside === `Failed to send: guest/${guest.id} is not a member of "team". Invite it, or send a DM to "guest/${guest.id}".` && (await guest.wait()).unread.total === 0, outside);
}

console.log("--- New sessions write to it");
{
  await surface.check(old); await surface.check(old);
  const sent = await send(lead, "@team", "tok-1-end", "now");
  check("the sender is told of no missing wake-up: about an old session nothing is known", !results.send("@team", sent).includes(`${oldName}/${old.id};`) && sent.recipients.find(({ id }: any) => id === old.id).waker === null, results.send("@team", sent));
  await send(dev, `@team/${old.id}`, "tok-2-end");
  check("it hears of messages whatever their urgency", await flagged("2|"));
  const { text, tokens } = await surface.check(old);
  check("and reads them in the form it knows", tokens.join() === "1,2" && text.includes("[pool:team] lead") && text.includes("[pool:team] dev") && !text.includes("urgency"), text);
  for (let i = 3; i <= 62; i++) await send(lead, "@team", `tok-${i}-end`);
  check("nothing is set aside for it, however much there is", (await surface.check(old)).tokens.length === 60);
  await surface.check(old);
}

console.log("--- Claims, notices, removal");
{
  await lead.post("/pool/claim", { pool_name, task: "import" });
  await old.tool("cct_invite_to_pool", { pool_name, peer: "guest" });
  await guest.post("/pool/create", { name: "other" });
  await guest.post("/pool/invite", { pool_name: "other", peers: [old.id] });
  const count = (await box.post("/message/unread-count", { peer_id: old.id }, { old: true })).data;
  check("a claim of others and a notice are no reason to stop it", count.total === 0, JSON.stringify(count));
  check("the notice comes with the next check", (await surface.check(old)).text.includes(`You were added to pool other by guest/${guest.id}.`));
  const removed = await guest.post("/pool/remove", { pool_name: "other", peer: old.id, reason: "a mistake" }), told = await surface.check(old);
  check("so does that of a removal", removed.ok && told.text.includes(`You were removed from pool other by guest/${guest.id}. Reason: "a mistake"`), told.text);
  const back = await surface.join(old, "other");
  check("it cannot join again, and reads why", back === 'Failed: You were removed from "other". A member must invite you again.', back);
  const list = await old.tool("cct_list_pools");
  check("the list of pools shows it as a member of its own only", list.split("\n").filter((line) => line.includes(oldName)).join().startsWith("- team:") && /^- other: .* 1 member\(s\): guest\(creator\)$/m.test(list), list);
  check("nor can anybody but the creator remove it from its own", (await lead.post("/pool/remove", { pool_name, peer: old.id })).code === "creator_only");
}

console.log("--- The end of a pool");
{
  await box.post("/pool/close", { peer_id: "cli", pool_name });
  check("a closed pool: the notice, then errors with the way out", (await surface.check(old)).text.includes("Pool team was closed by cli."));
  const joined = await surface.join(old, pool_name), sent = await surface.send(old, "@team", "x");
  check("an old session could once reopen it by joining", joined === 'Failed: Pool "team" has ended. Create a pool with this name to start a new one.', joined);
  check("it cannot write to it", !sent.ok && sent.text.includes('Pool "team" has ended.'), sent.text);
  const again = await surface.create(old, pool_name), context = (await old.tool("cct_pool_status", { pool_name }));
  check("the name begins a new pool without the old team", /^Pool "team" created/.test(again) && !context.includes("lead") && (await lead.post("/pool/context", { pool_name })).code === "not_a_member", context);
}
await box.close();
finish();
