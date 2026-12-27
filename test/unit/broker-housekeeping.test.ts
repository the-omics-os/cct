// What the broker does without being asked: it tells senders that a recipient is away, and deletes what is old enough.
// Contract since 0.2.8: the end of a session never takes its unread messages, and the sender hears of it once.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), DAY = 86_400_000;
const { all, get, meta, run, setMeta } = await import("../../broker/db.ts");
const { awakeNow } = await import("../../broker/presence.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const send = async (from: Session, to: string) => (await from.post("/message/send", { to, body: "text", urgency: "next" })).data.message_id as number;
const inbox = async (peer: Session) => (await peer.post("/message/inbox", { limit: 200 })).data.messages as any[];
const notices = async (peer: Session) => (await inbox(peer)).filter(({ msg_type }) => msg_type === "bounce");
const reported = (id: number, peer: Session) => !!get<{ bounced_at: string | null }>("SELECT bounced_at FROM message_recipients WHERE message_id = ? AND peer_id = ?", id, peer.id)!.bounced_at;
const exists = (table: string, id: number | string) => !!get(`SELECT 1 FROM ${table} WHERE id = ?`, id);

console.log("--- Offline notices");
{
  const sender = await broker.session("sender"), others = [await broker.session("offline-sender"), await broker.session("once:s", { name: "ended-sender" })];
  const keyed = await broker.session("keyed"), brief = await broker.session("once:1", { name: "brief" }), reader = await broker.session("reader"), old = await broker.session("old");
  await sender.post("/pool/create", { name: "team" });
  await sender.post("/pool/invite", { pool_name: "team", peers: ["keyed", "reader"] });
  const direct = await send(sender, "keyed"), directed = await send(sender, "@team/keyed"), broadcast = await send(sender, "@team"), last = await send(sender, "brief");
  const read = await send(sender, "reader"), ancient = await send(sender, "old"), theirs = [await send(others[0], "keyed"), await send(others[1], "keyed")];
  await reader.post("/message/read", { message_ids: [read] });
  run("UPDATE messages SET to_id = NULL, from_name = NULL WHERE id = ?", ancient);
  const cli = (await broker.post("/message/send", { peer_id: "cli", to: "keyed", body: "from the terminal" })).data.message_id;
  /** The sender stays online, the others do not. */
  const pass = async (ms: number) => { for (; ms > 0; ms -= 30_000) { broker.awake(Math.min(ms, 30_000)); await sender.heartbeat(); broker.housekeep(); } };

  broker.clock.advance(3 * 3_600_000);
  for (const each of [sender, keyed]) await each.heartbeat();
  broker.housekeep();
  check("a night's sleep of the computer is not reported", (await notices(sender)).length === 0);
  await pass(280_000);
  check("nor are the first five minutes", (await notices(sender)).length === 0 && !reported(direct, keyed));
  await pass(60_000);
  const texts = (await notices(sender)).map(({ body }) => body as string).sort();
  check("then one notice for each direct and directed message", texts.length === 3 && texts[0] === `Not delivered: #${last} to brief/${brief.id}. That session has ended.`
    && [direct, directed].every((id, i) => texts[i + 1] === `Still unread: #${id} to keyed/${keyed.id}, offline for 5m. It gets the message when it returns.`), texts.join("\n"));
  check("none for a broadcast, a read message, or one from before 0.3.0", !texts.some((text) => [broadcast, read, ancient].some((id) => text.includes(`#${id} `))) && !reported(ancient, old));
  await pass(600_000);
  check("and never a second one", (await notices(sender)).length === 3);
  check("a notice stops and wakes nobody", (await sender.wait()).unread.total === 0 && (await sender.wait()).notices === 3);
  check("messages of the command line are not reported", !reported(cli, keyed) && !all("SELECT 1 FROM messages WHERE msg_type = 'bounce' AND to_id = 'cli'").length);
  check("a sender that is offline finds its notice later", (await notices(others[0])).length === 1 && reported(theirs[0], keyed));
  check("a sender that cannot come back gets none", reported(theirs[1], keyed) && !all("SELECT 1 FROM messages WHERE to_id = ?", others[1].id).length);
  check("notices about notices do not exist", all("SELECT 1 FROM messages WHERE msg_type = 'bounce'").length === 4);
  const later = await send(sender, "keyed");
  await pass(600_000);
  check("nor a notice for what was sent to somebody offline: the answer said so", (await notices(sender)).length === 3 && reported(later, keyed));
  // Each look costs a read of every unread message, and somebody who is away for weeks can have thousands.
  run("UPDATE message_recipients SET bounced_at = NULL WHERE message_id = ?", later);
  await pass(60_000);
  check("whoever is away is looked at only once", !reported(later, keyed));
  const back = await broker.session("keyed"), ids = (await inbox(back)).map(({ message_id }) => message_id);
  check("the messages are there on return", back.id === keyed.id && [direct, directed, broadcast, later, cli].every((id) => ids.includes(id)));
  const again = await send(sender, "keyed");
  await pass(400_000);
  check("and when it goes away again, what was sent in between is reported", reported(again, keyed) && (await notices(sender)).some(({ body }) => body.startsWith(`Still unread: #${again} `)));
}

console.log("--- Clean-up");
{
  const stay = await broker.session("stay"), reader = await broker.session("a"), silent = await broker.session("silent"), wanted = await broker.session("wanted"), recent = await broker.session("recent"), brief = await broker.session("once:2");
  const here = [stay, reader];
  /** Days with somebody at work, so that the clock makes no long step. */
  const days = async (count: number) => { for (; count > 0; count--) { broker.clock.advance(DAY); awakeNow(); for (const each of here) await each.heartbeat(); } };
  await stay.post("/pool/create", { name: "open" });
  for (const each of [reader, silent]) await each.post("/pool/join", { pool_name: "open" });
  const empty = (await stay.post("/pool/create", { name: "empty" })).data.pool_id, told = (await stay.post("/pool/create", { name: "told" })).data.pool_id;
  const unread = await send(stay, "a"), both = await send(stay, "@open"), read = await send(stay, "a"), readPool = await send(stay, "@open"), onlySilent = await send(stay, "silent"), early = await send(stay, "wanted");
  await reader.post("/pool/join", { pool_name: "told" });
  const kept = await send(stay, "@told");
  for (const pool_name of ["empty", "told"]) { await stay.post("/pool/leave", { pool_name }); await reader.post("/pool/leave", { pool_name }); }
  await reader.post("/message/read", { message_ids: [read, readPool, both] });
  await silent.post("/message/read", { message_ids: [readPool] });
  await broker.post("/service/register", { id: "browser", name: "Browser", type: "http" });
  const flag = (peer: Session) => join(broker.dir, "flags", `${peer.id}.unread`);
  for (const peer of [silent, reader]) writeFileSync(flag(peer), "0||0\n");
  for (const peer of [silent, wanted, brief]) await peer.unregister();

  await days(13);
  await broker.clean();
  check("nothing in the first 14 days after the migration", exists("peers", brief.id) && exists("services", "browser"));
  await days(2);
  await broker.clean();
  check("then an identity that cannot come back", !exists("peers", brief.id));
  check("a service without a heartbeat for a week", !exists("services", "browser"));
  check("connections of yesterday, but not a living one", all<{ peer_id: string }>("SELECT DISTINCT peer_id FROM peer_connections").map(({ peer_id }) => peer_id).sort().join() === here.map(({ id }) => id).sort().join());
  check("all others stay", [silent, wanted, recent].every(({ id }) => exists("peers", id)) && [read, readPool].every((id) => exists("messages", id)));
  await recent.heartbeat();
  await days(12);
  const news = await send(stay, "wanted");
  await send(stay, "@open");   // Unread by the one that is long away, but not written to it.
  await days(4);
  check("both identities are still known", exists("peers", silent.id) && exists("peers", wanted.id));
  await broker.clean();
  check("after 30 days: messages that everybody has read, direct or in an open pool", !exists("messages", read) && !exists("messages", readPool));
  check("an unread one stays, however old", exists("messages", unread) && exists("messages", early));
  check("an identity that was away so long, with its flag file", !exists("peers", silent.id) && !existsSync(flag(silent)) && existsSync(flag(reader)));
  check("and what nobody but it had not read", !exists("messages", onlySilent) && !exists("messages", both));
  check("not one that somebody wrote to this week", exists("peers", wanted.id) && exists("messages", news));
  check("not one that was seen since", exists("peers", recent.id));
  check("a closed pool without messages, no other", !exists("pools", empty) && exists("pools", told) && exists("messages", kept) && get<{ status: string }>("SELECT status FROM pools WHERE name = 'open'")!.status === "active");
  await days(8);
  await broker.clean();
  check("a week later that one goes too, with its mail", !exists("peers", wanted.id) && !exists("messages", early) && exists("messages", news));
  check("no row is left that points to nothing", all("PRAGMA foreign_key_check").length === 0);

  const last = await broker.session("last"), alone = (await last.post("/pool/create", { name: "alone" })).data.pool_id;
  await days(31);
  const vanished = await broker.session("once:3");
  broker.clock.advance(4 * DAY);
  for (const each of here) await each.heartbeat();
  await broker.clean();
  check("after a step of more than three days no identity goes", exists("peers", last.id) && exists("peers", vanished.id) && meta("identities_kept_until")! > new Date(broker.clock.now() + 6.9 * DAY).toISOString());
  await days(6);
  await broker.clean();
  check("for a week", exists("peers", last.id));
  await days(2);
  await broker.clean();
  check("then it does, and its pool closes and goes", !exists("peers", last.id) && !exists("peers", vanished.id) && !exists("pools", alone));

  const asleep = [await broker.session("asleep-1"), await broker.session("asleep-2")];
  await days(29);
  for (const { id } of asleep) run("UPDATE peers SET last_seen = ? WHERE id = ?", new Date(broker.clock.now() - (id === asleep[0].id ? 31 : 29) * DAY).toISOString(), id);
  const cleaning = broker.clean();   // Deletes the first one and lets requests in.
  broker.clock.advance(4 * DAY);
  await cleaning;
  check("nor one that only looks old because the computer slept during a clean-up", !exists("peers", asleep[0].id) && exists("peers", asleep[1].id));

  for (let i = 0; i < 250; i++) run("INSERT INTO messages (from_id, body, seq, created_at) VALUES ('x', '', 0, '2026-01-01T00:00:00.000Z')");
  let turns = 0, over = false;
  const count = () => { if (!over) { turns++; setImmediate(count); } };
  count();
  await broker.clean();
  over = true;
  check("requests can be answered in between", turns >= 3 && !exists("messages", get<{ id: number }>("SELECT MAX(id) AS id FROM messages WHERE from_id = 'x'")!.id ?? 0), String(turns));
}

console.log("--- When");
{
  // This broker has been awake for some hours, so its first clean-up is due and then one every six hours.
  const due = async () => {
    setMeta("migrated_at", "2026-01-01T00:00:00.000Z");
    run("INSERT INTO messages (from_id, body, seq, created_at) VALUES ('due', '', 0, '2026-01-01T00:00:00.000Z')");
    broker.housekeep();
    return until("the message is deleted", () => !all("SELECT 1 FROM messages WHERE from_id = 'due'").length, 300).then(() => true, () => false);
  };
  broker.awake(3_600_000);
  check("after an hour", await due());
  await sleep(50);   // The rest of that clean-up would find the next message too.
  check("not at the next look", !await due());
  broker.awake(5.9 * 3_600_000);
  check("not before six hours", !await due());
  broker.awake(0.2 * 3_600_000);
  check("then again", await due());
}
await broker.close();
finish();
