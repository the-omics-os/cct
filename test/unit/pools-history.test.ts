// The history: pages of a pool, one message with its readers, the last direct messages; and that nobody sees what was not for it.
import { check, finish } from "../harness/check.ts";
import { results } from "../../shared/message-text.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), DAY_MS = 86_400_000;
const { get, run, tx } = await import("../../broker/db.ts");
const { insertMessage } = await import("../../broker/messages.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const send = async (from: Session, to: string, body: string, fields: object = {}) => (await from.post("/message/send", { to, body, urgency: "next", ...fields })).data.message_id as number;
const history = (peer: Session, fields: object = {}) => peer.post("/pool/history", fields);
const bodies = (messages: any[]) => messages.map(({ body }) => body).join();
const page = async (peer: Session, pool_name: string, fields: object = {}) => bodies((await history(peer, { pool_name, ...fields })).data.messages);
const one = async (peer: Session, message_id: number) => (await history(peer, { message_id })).data;
const cli = (body: object) => broker.post("/pool/history", { peer_id: "cli", ...body });
const lead = await broker.session("lead"), dev = await broker.session("dev"), ops = await broker.session("ops"), guest = await broker.session("guest");
const team = (await lead.post("/pool/create", { name: "team" })).data.pool_id as string;
for (const each of [dev, ops]) await each.post("/pool/join", { pool_name: "team" });

console.log("--- A pool, page by page");
{
  const ids: number[] = [];
  for (let i = 1; i <= 45; i++) ids.push(await send(lead, "@team", `m${i}`));
  const { messages, total } = (await history(dev, { pool_name: "team" })).data;
  check("the last 20, oldest first, and how many there are", messages.length === 20 && total === 45 && messages[0].body === "m26" && messages[19].body === "m45" && Object.keys(messages[0]).length === 14, bodies(messages));
  const second = (await history(dev, { pool_name: team, before: messages[0].message_id })).data;
  check("before a message; the total is that of the pool", second.messages[0].body === "m6" && second.messages[19].body === "m25" && second.total === 45);
  check("the first page of all", await page(dev, "team", { before: ids[2] }) === "m1,m2" && await page(dev, "team", { before: ids[0] }) === "" && await page(dev, "team", { before: 0 }) === "");
  check("the text says how to go on", results.history({ pool: "team" }, (await history(dev, { pool_name: "team" })).data, dev.id).startsWith(`@team, #${ids[25]} to #${ids[44]} (20 of 45). Older: before=${ids[25]}.\n#${ids[25]} lead/${lead.id} to @team, `));
  check("reading it marks nothing as read", (await dev.wait()).unread.total === 45);
  check("fields of another kind", (await history(dev, { pool_name: 7 })).code === "bad_request" && (await history(dev, { pool_name: "team", before: "x" })).code === "bad_request" && (await history(dev, { message_id: "1" })).code === "bad_request");
  check("a pool that does not exist, and one that is not yours", (await history(dev, { pool_name: "nowhere" })).code === "pool_not_found" && (await history(guest, { pool_name: "team" })).code === "not_a_member");
}

console.log("--- What went to one member");
{
  const directed = await send(lead, "@team/ops", "for ops"), all = await send(ops, "@team", "for all");
  await lead.post("/pool/invite", { pool_name: "team", peers: ["guest"] });
  check("only the sender and the recipient see it, everybody the message to all, nobody the notice of an invite", (await page(lead, "team")).endsWith(",m45,for ops,for all") && (await page(ops, "team")).endsWith(",m45,for ops,for all") && (await page(dev, "team")).endsWith(",m44,m45,for all"), await page(dev, "team"));
  check("the total counts what you may see", (await history(dev, { pool_name: "team" })).data.total === 46 && (await history(lead, { pool_name: "team" })).data.total === 47);
  check("alone it is not found either", (await history(dev, { message_id: directed })).code === "bad_reply_to" && (await one(ops, directed)).message.to_you === true && (await one(dev, all)).message.body === "for all");
  check("a new member sees what was said before it came, but not that", (await page(guest, "team")).endsWith(",m45,for all") && (await one(guest, all)).message.body === "for all" && (await history(guest, { message_id: directed })).code === "bad_reply_to");
  check("the command line sees everything", bodies((await cli({ pool_name: "team" })).data.messages).endsWith(",m45,for ops,for all") && (await cli({ message_id: directed })).data.recipients[0].id === ops.id);
  // From a broker of 0.2.x: neither recipient nor name of the sender.
  const old = (body: string, ...to: Session[]) => tx(() => insertMessage({ pool_id: team, from_id: lead.id, from_name: null, body, msg_type: "chat", to_id: null }, to.map(({ id }) => id))).message_id;
  const perhaps = old("perhaps for ops", ops), both = old("old, for two", dev, ops);
  check("an old message with one recipient may have been for that one: others do not see it", (await page(dev, "team")).endsWith(",for all,old, for two") && (await history(dev, { message_id: perhaps })).code === "bad_reply_to"
    && (await page(ops, "team")).endsWith(",perhaps for ops,old, for two") && (await one(ops, both)).message.from_name === "lead", await page(dev, "team"));
  const event = tx(() => insertMessage({ pool_id: team, from_id: lead.id, from_name: "lead", body: "event", msg_type: "service_event", to_id: null }, [ops.id])).message_id;
  check("a service message is seen by whom it reached", (await one(ops, event)).message.body === "event" && !(await page(dev, "team")).includes("event"));
}

console.log("--- One message");
{
  const long = `${"x".repeat(40_000)}ä`, id = await send(lead, "@team", long);
  await ops.unregister();
  await dev.post("/message/read", { message_ids: [id] });
  const { message, recipients } = await one(lead, id);
  check("the whole body, however long", message.body === long && message.message_id === id && message.pool_name === "team");
  check("who has read it and who has not, with their state", recipients.map(({ name, read_at, state }: any) => `${name} ${!!read_at} ${state}`).join() === "dev true online,guest false online,ops false offline" && Object.keys(recipients[0]).sort().join() === "id,last_seen,name,read_at,state", JSON.stringify(recipients));
  const text = results.history({ offset: 40_000 }, { message, recipients }, lead.id, broker.clock.now());
  check("the text, from an offset", text === `#${id} lead/${lead.id} to @team, ${message.created_at}\n> ä\nRead by 1 of 3: dev/${dev.id}. Not yet: guest/${guest.id}, ops/${ops.id} (offline 0s).`, text);
  const dm = await send(lead, "dev", "private"), told = tx(() => insertMessage({ pool_id: null, from_id: "system", from_name: null, body: "a notice", msg_type: "bounce", to_id: dev.id }, [dev.id])).message_id;
  check("a direct message: both sides, nobody else", (await one(lead, dm)).message.to_id === dev.id && (await one(dev, dm)).message.to_you === true && (await history(guest, { message_id: dm })).code === "bad_reply_to");
  check("a notice: whoever got it", (await one(dev, told)).message.body === "a notice" && (await history(lead, { message_id: told })).code === "bad_reply_to");
  check("no such message", (await history(lead, { message_id: 999_999 })).error === "#999999 is not a message you sent or received.");
  await ops.heartbeat();
}

console.log("--- Former members");
{
  const last = await send(lead, "@team", "until here");
  broker.clock.advance(10);
  await ops.post("/pool/leave", { pool_name: "team" });
  await lead.post("/pool/remove", { pool_name: "team", peer: "guest" });
  broker.clock.advance(10);
  const later = await send(lead, "@team", "afterwards");
  for (const [who, peer] of Object.entries({ "one that left": ops, "one that was removed": guest })) {
    check(`${who} reads up to the time it left`, (await page(peer, "team")).endsWith(",until here") && (await one(peer, last)).message.body === "until here" && (await history(peer, { message_id: later })).code === "bad_reply_to", await page(peer, "team"));
  }
  check("but answers only what it got", (await guest.post("/message/send", { to: "", reply_to: 1, body: "x" })).code === "bad_reply_to" && (await guest.post("/message/send", { to: "", reply_to: last, body: "x" })).data.pool === null);
  broker.clock.advance(10);
  await lead.post("/pool/close", { pool_name: "team" });
  check("closing the pool adds nothing for them", (await page(ops, "team")).endsWith(",until here") && (await page(guest, "team")).endsWith(",until here"));
  check("whoever was in it to the end reads all of it, also by its ID", (await page(dev, "team")).endsWith(",afterwards") && (await page(lead, team)).endsWith(",afterwards"));
  const next = (await ops.post("/pool/create", { name: "team" })).data.pool_id;
  await send(ops, "@team", "the new team");
  check("a new pool of that name shares nothing with it", await page(ops, "team") === "the new team" && (await history(dev, { pool_name: "team" })).code === "not_a_member" && (await page(ops, team)).endsWith(",until here") && (await page(dev, `team~${team}`)).endsWith(",afterwards") && next !== team);
}

{
  // A broker is faster than a millisecond, and only the time tells what a former member may read.
  let right = 0;
  for (let i = 0; i < 20; i++) {
    const pool_name = `quick-${i}`;
    await lead.post("/pool/create", { name: pool_name });
    await send(lead, `@${pool_name}`, "early");
    for (const each of [dev, ops, guest]) await each.post("/pool/join", { pool_name });
    await Promise.all([dev.post("/pool/leave", { pool_name }), ...["ops", "guest"].map((peer) => lead.post("/pool/remove", { pool_name, peer }))]);
    await send(lead, `@${pool_name}`, "later");
    for (const each of [dev, ops, guest]) if (await page(each, pool_name) === "early") right++;
  }
  check("nor does it see what is sent at once after it is out, however fast that is", right === 60, `${right} of 60`);
}

{
  // The clock of a computer can be set back. The end of a membership then lies in the future.
  const pool_name = "clock", gone = await broker.session("gone"), away = await broker.session("once:9", { name: "away" });
  await lead.post("/pool/create", { name: pool_name });
  for (const each of [dev, gone, away]) await each.post("/pool/join", { pool_name });
  await send(lead, "@clock", "long before");
  broker.clock.advance(2 * 3_600_000);
  for (const each of [lead, dev, gone, away]) await each.heartbeat();
  await lead.post("/pool/remove", { pool_name, peer: "gone" });
  await dev.post("/pool/leave", { pool_name });
  await away.unregister();   // Its membership ends with it.
  broker.clock.advance(-3_600_000);
  const secret = await send(lead, "@clock", "after they were out");
  check("nor what is sent after the clock was set back", await page(gone, pool_name) === "long before" && await page(dev, pool_name) === "long before" && (await history(gone, { message_id: secret })).code === "bad_reply_to", `${await page(gone, pool_name)} | ${await page(dev, pool_name)}`);
  await away.heartbeat();
  check("one whose membership ended with its session still gets it back", (await page(away, pool_name)) === "long before,after they were out" && (await lead.post("/pool/context", { pool_name })).data.members.length === 2);
  broker.clock.advance(3_600_000);
}

console.log("--- Direct messages");
{
  const none = await history(await broker.session("newcomer"));
  check("none", none.data.messages.length === 0 && !("total" in none.data) && results.history({}, none.data, "x") === "No direct messages.");
  const a = await broker.session("a"), b = await broker.session("b");
  for (let i = 1; i <= 12; i++) { await send(a, "b", `a${i}`); await send(b, "a", `b${i}`); }
  await a.post("/pool/create", { name: "pair" });
  await b.post("/pool/join", { pool_name: "pair" });
  await send(a, "@pair/b", "in a pool");
  await send(b, "dev", "to somebody else");
  const old = await send(b, "a", "old");
  run("UPDATE messages SET to_id = NULL, from_name = NULL WHERE id = ?", old);   // As a broker of 0.2.x stored it.
  await broker.post("/message/send", { peer_id: "cli", to: "a", body: "from the terminal" });
  tx(() => insertMessage({ pool_id: null, from_id: "system", from_name: null, body: "a notice", msg_type: "bounce", to_id: a.id }, [a.id]));
  const mine = (await history(a)).data.messages;
  check("the last 20 that you sent or got, oldest first, without notices", bodies(mine) === `${[...Array(9)].map((_, i) => `a${i + 4},b${i + 4}`).join()},old,from the terminal`, bodies(mine));
  check("each with its other side, also one from before 0.3.0", mine.every((message: any) => (message.to_id === a.id) === message.to_you && [a.id, b.id].includes(message.to_id)) && mine.at(-2).from_name === "b");
  check("the command line has its own", bodies((await cli({})).data.messages) === "from the terminal");
}

console.log("--- Retention");
{
  // Those who were here stay; the pool is open and stays so.
  const reader = await broker.session("reader"), sleeper = await broker.session("sleeper"), here = [lead, reader];
  const id = (await lead.post("/pool/create", { name: "long" })).data.pool_id;
  for (const each of [reader, sleeper]) await each.post("/pool/join", { pool_name: "long" });
  const days = async (count: number) => { for (; count > 0; count--) { broker.clock.advance(DAY_MS); broker.awake(1); for (const each of here) await each.heartbeat(); } };
  const all = await send(lead, "@long", "read by all"), half = await send(lead, "@long", "read by one"), directed = await send(lead, "@long/reader", "directed");
  await reader.post("/pool/claim", { pool_name: "long", task: "kept" });
  await reader.post("/pool/unclaim", { pool_name: "long", task: "kept", done: true });
  await reader.post("/message/read", { message_ids: [all, half, directed] });
  await sleeper.post("/message/read", { message_ids: [all] });
  await days(29);
  await sleeper.heartbeat();
  await broker.clean();
  check("30 days a pool keeps everything", await page(lead, "long") === "read by all,read by one,directed");
  await days(2);
  const fresh = await send(lead, "@long", "fresh", { reply_to: all });
  await broker.clean();
  check("then what everybody has read goes, also in an open pool; what somebody has not read stays", await page(lead, "long") === "read by one,fresh" && (await history(lead, { pool_name: "long" })).data.total === 2);
  check("a reply to a message that is gone still stands", (await history(lead, { message_id: all })).code === "bad_reply_to" && (await one(lead, fresh)).message.reply_to === all);
  check("members and claims stay", (await lead.post("/pool/context", { pool_name: "long" })).data.members.length === 3 && (await lead.post("/pool/context", { pool_name: "long" })).data.claims[0].task === "kept");
  await reader.post("/message/read", { message_ids: [fresh] });
  await days(31);   // The sleeper has been away for too long: its identity goes, and nobody waits for the message any more.
  await broker.clean();
  check("the last one that had not read it is deleted: the message goes too", await page(lead, "long") === "" && (await lead.post("/pool/context", { pool_name: "long" })).data.members.length === 2);
  await lead.post("/pool/close", { pool_name: "long" });
  check("a pool of that age stays as long as somebody has a notice of it to read", (await broker.clean(), !!get("SELECT 1 FROM pools WHERE id = ?", id)));
  const { messages } = (await reader.post("/message/inbox")).data;
  check("the notice of the end arrived", messages.at(-1).msg_type === "pool_closed");
  await reader.post("/message/read", { message_ids: messages.map(({ message_id }: any) => message_id) });
  await days(31);
  await broker.clean();
  check("then pool, members and claims go together", !get("SELECT 1 FROM pools WHERE id = ?", id) && !get("SELECT 1 FROM pool_claims WHERE pool_id = ?", id) && !get("SELECT 1 FROM pool_members WHERE pool_id = ?", id));
}
await broker.close();
finish();
