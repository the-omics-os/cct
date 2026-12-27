// Send, reply, addresses, inbox, acknowledgement and the log of the command line, as clients of 0.3.0 see them.
import { check, finish } from "../harness/check.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { all, get, iso, run, tx } = await import("../../broker/db.ts");
const { insertMessage } = await import("../../broker/messages.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const CLI = { peer_id: "cli" }, NO_TOKEN = { headers: { Authorization: "" } };
let pools = 0;
/** A new pool; the first member creates it. */
async function pool(...members: Session[]) {
  const name = `pool-${++pools}`, { data } = await members[0].post("/pool/create", { name });
  for (const member of members.slice(1)) await member.post("/pool/join", { pool_name: name });
  return { id: data.pool_id as string, name, all: `@${name}` };
}
const send = (from: Session, to: string, fields: object = {}) => from.post("/message/send", { to, body: "text", ...fields });
const refusal = async (name: string, code: string, from: Session, to: string, fields: object = {}, text = /./) => {
  const before = all("SELECT id FROM messages").length, answer = await send(from, to, fields);
  return check(name, answer.code === code && answer.status === 200 && text.test(answer.error!) && all("SELECT id FROM messages").length === before, JSON.stringify(answer));
};
const inbox = async (peer: Session, fields: object = {}) => (await peer.post("/message/inbox", fields)).data;
const bodies = async (peer: Session, fields: object = {}) => (await inbox(peer, fields)).messages.map((message: any) => message.body).join();
const readAll = async (peer: Session) => { const ids = (await inbox(peer, { limit: 200, max_bytes: 1e9 })).messages.map((message: any) => message.message_id); return (await peer.post("/message/read", { message_ids: ids })).data; };

const lead = await broker.session("lead", { git_branch: "main" }), dev = await broker.session("dev"), ops = await broker.session("ops");
const team = await pool(lead, dev, ops);

console.log("--- One recipient, one member, a whole pool");
{
  const dm = await send(lead, "dev");
  check("a direct message: `now` by default, and who gets it", dm.ok && dm.data.pool === null && dm.data.urgency === "now" && dm.data.recipients.length === 1
    && dm.data.recipients[0].id === dev.id && dm.data.recipients[0].state === "online" && dm.data.recipients[0].waker === false && !("duplicate" in dm.data), JSON.stringify(dm));
  const directed = (await send(lead, `${team.all}/ops`, { urgency: "next" })).data;
  check("a message to one member", directed.pool.id === team.id && directed.pool.name === team.name && directed.urgency === "next" && directed.recipients.map((peer: any) => peer.id).join() === ops.id);
  const all = (await send(lead, team.all, { urgency: "now" })).data;
  check("a broadcast goes to everybody else", all.recipients.map((peer: any) => peer.id).sort().join() === [dev.id, ops.id].sort().join() && (await inbox(lead)).messages.length === 0);
  check("a pool by its ID", (await send(lead, `@${team.id}`, { urgency: "next" })).data.pool.name === team.name && (await send(lead, `@${team.id}/${dev.id}`)).data.recipients[0].id === dev.id);

  const [first, , third] = (await inbox(dev)).messages;
  check("the direct message in the inbox", first.message_id === dm.data.message_id && first.pool_id === null && first.pool_name === null && first.from_id === lead.id && first.from_name === "lead"
    && first.from_cwd === "/work" && first.from_branch === "main" && first.to_id === dev.id && first.to_you === true && first.reply_to === null && first.urgency === "now" && first.msg_type === "chat"
    && Date.parse(first.created_at) > 0 && Object.keys(first).length === 14, JSON.stringify(first));
  check("a broadcast is not `to you`, a directed message is", (await inbox(dev)).messages[1].to_id === null && (await inbox(dev)).messages[1].to_you === false && third.urgency === "next");
  const mine = (await inbox(ops)).messages[0];
  check("the member's message names pool and recipient", mine.pool_id === team.id && mine.to_id === ops.id && mine.to_you === true);
  const lonely = await pool(lead);
  const alone = await send(lead, lonely.all, { urgency: "now" });
  check("a pool without other members is no error", alone.ok && alone.data.recipients.length === 0);
  await readAll(dev); await readAll(ops);
}

console.log("--- Refusals: nothing is stored");
{
  const guest = await broker.session("guest"), closed = await pool(lead);
  await lead.post("/pool/leave", { pool_name: closed.name });
  await refusal("a broadcast without urgency", "urgency_required", lead, team.all);
  await refusal("an unknown urgency", "bad_request", lead, "dev", { urgency: "later" }, /"urgency"/);
  await refusal("no text", "empty", lead, "dev", { body: "" });
  await refusal("no body", "empty", lead, "dev", { body: undefined });
  await refusal("a body that is no text", "bad_request", lead, "dev", { body: { a: 1 } }, /"body"/);
  await refusal("65,537 bytes", "too_large", lead, "dev", { body: `${"ä".repeat(32_768)}x` }, /65537 bytes/);
  check("65,536 bytes are allowed", (await send(lead, "dev", { body: "ä".repeat(32_768) })).ok && (await bodies(dev)).length === 32_768);
  await refusal("neither destination nor reply", "bad_request", lead, "", {}, /"to" or "reply_to" is required/);
  await refusal("to yourself", "to_self", lead, "lead");
  await refusal("to yourself in a pool", "to_self", lead, `${team.all}/lead`);
  await refusal("a pool that does not exist", "pool_not_found", lead, "@nowhere", { urgency: "now" });
  await refusal("a pool that has ended", "pool_ended", lead, closed.all, { urgency: "now" });
  await refusal("a sender outside the pool", "not_a_member", guest, team.all, { urgency: "now" });
  await refusal("also to one member", "not_a_member", guest, `${team.all}/dev`);
  await refusal("a peer outside the pool", "target_not_a_member", lead, `${team.all}/guest`, {}, /^guest\/[0-9a-f]{8} is not a member of "pool-1"/);
  await refusal("a wrong secret", "bad_secret", { ...guest, post: (path: string, body: object) => broker.post(path, { ...guest.auth, peer_secret: "x", ...body }) } as Session, "dev");
  for (const client_key of ["", "k".repeat(65), 5]) await refusal(`client_key ${JSON.stringify(client_key).slice(0, 9)}`, "bad_request", lead, "dev", { client_key }, /"client_key"/);
  check("without a token a new send is refused", (await broker.post("/message/send", { ...lead.auth, to: "dev", body: "x" }, NO_TOKEN)).status === 401);
}

console.log("--- Addresses");
{
  await readAll(dev);
  const api = await broker.session("api"), api2 = await broker.session("api-2");
  const target = async (to: string) => (await send(lead, to)).data?.recipients[0].id;
  check("ID, ID/name, name/ID, name", await target(api.id) === api.id && await target(`${api.id}/api`) === api.id && await target(`api/${api.id}`) === api.id && await target("api") === api.id);
  await refusal("a pair that does not fit", "peer_not_found", lead, `${api.id}/api-2`);
  const missing = await send(lead, "api-");
  check("the beginning of a name is never enough; the answer names the candidates", missing.code === "peer_not_found" && missing.details.candidates.map((peer: any) => peer.id).join() === api2.id && missing.error!.includes('"api-"'), JSON.stringify(missing));
  check("also for an ID", (await send(lead, api.id.slice(0, 7))).details.candidates[0]?.id === api.id);
  check("two characters are too few for candidates", (await send(lead, "ap")).details.candidates.length === 0);
  check("names are case-sensitive", (await send(lead, "API")).code === "peer_not_found");
  await api.unregister();
  const stored = (await send(lead, "api")).data;
  check("an offline peer gets it, not the one with a similar name", stored.recipients[0].id === api.id && stored.recipients[0].state === "offline");
  const twin = await broker.session("api-twin", { name: "api" });
  check("a name of somebody online wins over the same name offline", await target("api") === twin.id);
  const third = await broker.session("api-third", { name: "api" }), ambiguous = await send(lead, "api");
  check("two online peers with one name: refused, with both", ambiguous.code === "peer_ambiguous" && /names 2 peers/.test(ambiguous.error!) && ambiguous.details.candidates.map((peer: any) => peer.id).sort().join() === [twin.id, third.id].sort().join());
  for (const peer of [twin, third]) await peer.unregister();
  check("three offline ones too", (await send(lead, "api")).details.candidates.length === 3);
  const members = await pool(lead, third);
  check("nor does the answer about a pool name a similar peer that is not in it", (await send(lead, `${members.all}/api-`)).details.candidates.length === 0);
  check("in a pool only its members count", (await send(lead, `${members.all}/api`)).data.recipients[0].id === third.id);
  const ended = await broker.session(null, { name: "ended" });
  await ended.unregister();
  await refusal("a session that cannot come back has no address", "peer_not_found", lead, "ended");
  await refusal("not even by its ID", "peer_not_found", lead, ended.id);
  const named = await broker.session("x", { name: api2.id });
  check("an ID wins over the same text as a name", await target(api2.id) === api2.id && named.id !== api2.id);
  const slash = await pool(lead, dev), a = await pool(lead, ops);
  run("UPDATE pools SET name = ? WHERE id = ?", `${a.name}/dev`, slash.id);
  check("a pool of 0.2.x with a slash in its name", (await send(lead, `@${a.name}/dev`, { urgency: "next" })).data.pool.id === slash.id);
}

console.log("--- Replies");
{
  await readAll(dev); await readAll(ops); await readAll(lead);
  const id = async (answer: ReturnType<typeof send>) => (await answer).data.message_id as number;
  const reply = async (from: Session, reply_to: number, fields: object = {}) => (await send(from, "", { reply_to, ...fields })).data;
  const dm = await id(send(lead, "dev")), broadcast = await id(send(lead, team.all, { urgency: "next" })), directed = await id(send(lead, `${team.all}/dev`));
  const answer = await reply(dev, dm);
  check("to a direct message: its sender", answer.pool === null && answer.recipients[0].id === lead.id && answer.urgency === "now");
  check("to a broadcast: its sender alone, in the pool", (await reply(ops, broadcast)).pool.id === team.id && (await reply(ops, broadcast)).recipients.map((peer: any) => peer.id).join() === lead.id);
  check("to your own directed message: its recipient", (await reply(lead, directed)).recipients[0].id === dev.id && (await reply(lead, directed)).pool.id === team.id);
  check("the number is stored", (await inbox(lead)).messages[0].reply_to === dm);
  const kept = (await send(ops, "dev", { reply_to: broadcast })).data;
  check("a reply may go to somebody else", kept.recipients[0].id === dev.id && kept.pool === null);
  await refusal("your own broadcast has no single sender", "reply_no_target", lead, "", { reply_to: broadcast });
  await refusal("a message of others", "bad_reply_to", ops, "", { reply_to: dm }, new RegExp(`#${dm} `));
  await refusal("a directed message of others, also in your pool", "bad_reply_to", ops, "dev", { reply_to: directed });
  await refusal("a message that does not exist", "bad_reply_to", ops, "", { reply_to: 999_999 });
  const late = await broker.session("late"), earlier = await pool(lead, dev), before = await id(send(lead, earlier.all, { urgency: "next" }));
  await refusal("a broadcast of a pool you are not in", "bad_reply_to", late, "", { reply_to: before });
  await late.post("/pool/join", { pool_name: earlier.name });
  check("after the join you can answer what was said before", (await reply(late, before)).recipients[0].id === lead.id);
  await lead.post("/pool/leave", { pool_name: earlier.name });
  check("whoever has left gets the reply as a direct message", (await reply(dev, before)).pool === null);
  const notice = (await inbox(dev)).messages.length && tx(() => insertMessage({ pool_id: null, from_id: "system", from_name: null, body: "notice", msg_type: "bounce", to_id: dev.id }, [dev.id])).message_id;
  await refusal("nobody answers a notice", "reply_no_target", dev, "", { reply_to: notice });
  const cli = (await broker.post("/message/send", { ...CLI, to: "dev", body: "from the terminal" })).data.message_id;
  await refusal("or the command line", "reply_no_target", dev, "", { reply_to: cli });
  // From before 0.3.0: neither recipient nor name of the sender is on the message.
  run("UPDATE messages SET to_id = NULL, from_name = NULL WHERE id IN (?, ?)", dm, directed);
  check("your own direct message from before 0.3.0", (await reply(lead, dm)).recipients[0].id === dev.id);
  await refusal("a pool message from then may have been for one member only", "bad_reply_to", ops, "", { reply_to: directed });
  const gone = await broker.session(null, { name: "gone" }), last = await id(send(gone, "dev"));
  await gone.unregister();
  await refusal("a sender that cannot come back", "peer_not_found", dev, "", { reply_to: last });
}

console.log("--- Repeated sends");
{
  await readAll(dev); await readAll(ops);
  const first = (await send(lead, team.all, { urgency: "next", client_key: "k1" })).data, again = (await send(lead, team.all, { urgency: "next", client_key: "k1" })).data;
  check("the same key: the first message again", again.message_id === first.message_id && again.duplicate === true && again.urgency === "next" && again.pool.id === team.id && again.recipients.length === 2 && (await inbox(dev)).messages.length === 1, JSON.stringify(again));
  await refusal("the same key with another text", "key_reused", lead, team.all, { urgency: "next", client_key: "k1", body: "other" });
  check("the key of another sender is another key", (await send(ops, "dev", { client_key: "k1" })).data.duplicate === undefined);
  const short = await pool(lead, dev);
  const said = (await send(lead, `${short.all}/dev`, { client_key: "k2" })).data;
  await dev.post("/pool/leave", { pool_name: short.name });
  await lead.post("/pool/leave", { pool_name: short.name });
  check("a repeat is answered although the pool has ended since", (await send(lead, `${short.all}/dev`, { client_key: "k2" })).data.message_id === said.message_id);
  const cut = { body: "cut in the middle of an emoji \ud83d", client_key: "k3" }, sent = await send(lead, "dev", cut), repeated = await send(lead, "dev", cut);
  check("also of a text that the database cannot store as it is", sent.ok && repeated.data?.duplicate === true && repeated.data.message_id === sent.data.message_id, JSON.stringify(repeated));
}

console.log("--- Offline recipients");
{
  const away = await broker.session("away"), here = await broker.session("here"), both = await pool(lead, away, here), guest = await broker.session("once:1", { name: "short" });
  await guest.post("/pool/join", { pool_name: both.name });
  await away.unregister();
  broker.awake(50_000);
  for (const each of [lead, here, dev, ops]) await each.heartbeat();
  const sent = (await send(lead, both.all, { urgency: "now" })).data, states = Object.fromEntries(sent.recipients.map((peer: any) => [peer.name, peer.state]));
  check("the answer says who is offline, and leaves out who cannot return", states.away === "offline" && states.here === "online" && sent.recipients.length === 2, JSON.stringify(states));
  const noted = (id: number, peer: Session) => get<{ bounced_at: string | null }>("SELECT bounced_at FROM message_recipients WHERE message_id = ? AND peer_id = ?", id, peer.id)!.bounced_at;
  const dm = (await send(lead, "away")).data.message_id;
  check("no notice has to follow for them", !!noted(sent.message_id, away) && !noted(sent.message_id, here) && !!noted(dm, away));
  const back = await broker.session("away");
  check("the messages wait for the return", (await bodies(back)) === "text,text");
}

console.log("--- Inbox pages and acknowledgement");
{
  const a = await broker.session("reader"), pair = await pool(lead, a);
  const batch = async (count: number, to: string, text = "") => { for (let i = 1; i <= count; i++) await send(lead, to, { urgency: "next", body: `${text}${i}` }); };
  await batch(45, "reader");
  const page = await inbox(a), ids = page.messages.map((message: any) => message.message_id);
  check("40 messages, the oldest first, and how many wait", page.messages.length === 40 && page.waiting === 5 && page.set_aside.length === 0 && page.messages[0].body === "1" && ids.join() === [...ids].sort((x, y) => x - y).join());
  check("reading the inbox changes nothing", (await inbox(a)).waiting === 5);
  check("without those that were handed over", await bodies(a, { exclude_ids: ids }) === "41,42,43,44,45");
  check("a limit", (await inbox(a, { limit: 3 })).messages.length === 3 && (await inbox(a, { limit: 3 })).waiting === 42 && (await inbox(a, { limit: 0 })).messages.length === 1 && (await inbox(a, { limit: 999 })).messages.length === 45);
  check("a page is limited in bytes and holds at least one message", (await inbox(a, { max_bytes: 1 })).messages.length === 1 && (await inbox(a, { max_bytes: 1_000 })).messages.length < 5);
  const read = (await a.post("/message/read", { message_ids: ids })).data;
  check("read marks them once", read.marked_read === 40 && (await a.post("/message/read", { message_ids: ids })).data.marked_read === 0 && (await inbox(a)).messages.length === 5);
  check("nobody marks messages of others", (await dev.post("/message/read", { message_ids: [(await inbox(a)).messages[0].message_id] })).data.marked_read === 0 && (await inbox(a)).messages.length === 5);
  for (const message_ids of [["1"], [1.5], 7, Array(1_001).fill(1)]) check(`message_ids ${JSON.stringify(message_ids).slice(0, 12)} is refused`, (await a.post("/message/read", { message_ids })).code === "bad_request");
  check("a client of 0.2.x may confirm more at once: it gets its whole inbox in one answer", (await broker.post("/message/read", { ...a.auth, message_ids: Array(1_001).fill(1) }, { old: true })).ok);
  for (const aside of [7, [{ pool_id: 1, last_id: 1 }], [null]]) check(`aside ${JSON.stringify(aside)} is refused`, (await a.post("/message/read", { message_ids: [], aside })).code === "bad_request");
  await readAll(a);

  await batch(51, pair.all, "b");
  await send(lead, "reader", { body: "direct" });
  const long = await inbox(a), [cut] = long.set_aside;
  check("51 broadcasts of one pool: all but the newest 30 are set aside, direct messages never", long.set_aside.length === 1 && cut.pool_id === pair.id && cut.pool_name === pair.name && cut.count === 21 && cut.last_id < long.messages[0].message_id
    && long.messages.length === 31 && long.messages[0].body === "b22" && long.messages[30].body === "direct" && long.waiting === 0, JSON.stringify(long.set_aside));
  check("they still count", (await a.wait()).unread.total === 52);
  const shown = long.messages.map((message: any) => message.message_id);
  check("they do not come back while the page is handed over", (await inbox(a, { exclude_ids: shown })).messages.length === 0 && (await inbox(a, { exclude_ids: shown })).set_aside.length === 0);
  check("they are confirmed together with the page", (await a.post("/message/read", { message_ids: shown, aside: [{ pool_id: pair.id, last_id: cut.last_id }] })).data.marked_read === 52 && (await a.wait()).unread.total === 0);
  await send(lead, pair.all, { urgency: "next" });
  await send(lead, `${pair.all}/reader`);
  const second = await pool(lead, a), theirs = (await send(lead, second.all, { urgency: "next" })).data.message_id;
  check("aside marks broadcasts of its pool only", (await a.post("/message/read", { message_ids: [], aside: [{ pool_id: pair.id, last_id: 1e9 }] })).data.marked_read === 1 && (await inbox(a)).messages.length === 2);
  await a.post("/message/read", { message_ids: [theirs] });
  await a.post("/pool/leave", { pool_name: second.name });
  await a.post("/pool/leave", { pool_name: pair.name });
  check("messages of a pool that you left still arrive", (await inbox(a)).messages.length === 1 && (await a.wait()).unread.total === 1);
}

console.log("--- A message answers the wait of its recipient");
{
  const a = await broker.session("waiting"), { cursor } = await a.wait(), waiting = a.wait({ cursor, timeout_ms: 5_000 });
  await broker.post("/message/send", { ...CLI, to: "waiting", body: "wake up" });
  const answer = await waiting;
  check("at once, with what it needs to know", answer.changed && answer.unread.total === 1 && answer.items[0].from_id === "cli" && answer.items[0].to_you === true && answer.items[0].urgency === "now");
  const parked = a.wait({ cursor: answer.cursor, timeout_ms: 5_000 });
  await readAll(a);
  check("so does reading in another process", (await parked).unread.total === 0);
}

console.log("--- The command line");
{
  const sent = await broker.post("/message/send", { ...CLI, to: team.all, body: "for all" });
  check("it writes to any pool, with `now` by default, and is no member", sent.data.urgency === "now" && sent.data.recipients.length === 3);
  check("its messages come from `cli`", (await inbox(dev)).messages.at(-1).from_name === "cli");
  check("without a token nobody is `cli`", (await broker.post("/message/send", { ...CLI, to: "dev", body: "x" }, NO_TOKEN)).status === 401);
  const history = (fields: object = {}) => broker.post("/message/history", fields), last = (await history()).data;
  check("history: the last 50 of all, ascending", last.length === 50 && last.at(-1).message_id === sent.data.message_id && last[0].message_id < last[49].message_id && last.at(-1).to_you === false);
  const one = (await history({ pool_name: team.name, limit: 2 })).data;
  check("of one pool", one.length === 2 && one[1].message_id === sent.data.message_id && one.every((message: any) => message.pool_name === team.name));
  check("before a message", (await history({ pool_name: team.id, limit: 1, before_id: sent.data.message_id })).data[0].message_id === one[0].message_id);
  check("a limit has a limit", (await history({ limit: 0 })).data.length === 1);
  check("of a pool that does not exist", (await history({ pool_name: "nowhere" })).code === "pool_not_found");
  check("not without a token", (await broker.post("/message/history", {}, { old: true })).status === 401);
  const direct = (await history({ limit: 500 })).data.find((message: any) => message.pool_id === null && message.from_id === lead.id);
  check("a direct message from before 0.3.0 still names its recipient", direct.to_id === dev.id && direct.from_name === "lead", JSON.stringify(direct));
}
check("times are stored as ISO text", all<{ created_at: string }>("SELECT created_at FROM messages").every(({ created_at }) => created_at.length === iso().length));
await broker.close();
finish();
