// What a member learns of its pool, who may remove members and close the pool, and what those who are out of it still get.
import { check, finish } from "../harness/check.ts";
import { contextText, results } from "../../shared/message-text.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), DAY_MS = 86_400_000;
const { all, get, iso, run, tx } = await import("../../broker/db.ts");
const { restoreAllMemberships } = await import("../../broker/pools.ts");
const { insertMessage } = await import("../../broker/messages.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const cli = (path: string, body: object = {}) => broker.post(path, { peer_id: "cli", ...body });
const row = (id: string) => get<{ name: string; status: string }>("SELECT * FROM pools WHERE id = ?", id)!;
const inbox = async (peer: Session) => (await peer.post("/message/inbox", { limit: 200 })).data.messages as any[];
const notices = async (peer: Session, kind: string) => (await inbox(peer)).filter(({ msg_type }) => msg_type === kind).map(({ body }) => body as string);
const send = async (from: Session, to: string, body = "text") => (await from.post("/message/send", { to, body, urgency: "next" })).data.message_id as number;
const join = (peer: Session, pool_name: string) => peer.post("/pool/join", { pool_name });
const context = (peer: Session, pool_name: string) => peer.post("/pool/context", { pool_name });
const remove = (peer: Session, pool_name: string, name: string, fields: object = {}) => peer.post("/pool/remove", { pool_name, peer: name, ...fields });
const close = (peer: Session, pool_name: string, fields: object = {}) => peer.post("/pool/close", { pool_name, ...fields });
const info = async (peer: Session, scope?: string) => (await peer.post("/pool/info", { scope })).data.pools as any[];
/** A pool with these members; the first one creates it. Returns its ID. */
async function pool(name: string, ...members: Session[]): Promise<string> {
  const { data } = await members[0].post("/pool/create", { name });
  for (const member of members.slice(1)) await join(member, name);
  return data.pool_id;
}
const lead = await broker.session("lead"), dev = await broker.session("dev"), ops = await broker.session("ops");

console.log("--- Context");
{
  const id = (await lead.post("/pool/create", { name: "billing", purpose: "Ship it" })).data.pool_id;
  await lead.post("/pool/invite", { pool_name: "billing", peers: ["ops"] });
  for (let i = 1; i <= 12; i++) await send(lead, "@billing", `b${i}`);
  await send(lead, "@billing/ops", "only for ops");
  await lead.post("/message/send-cli", { pool_name: "billing", body: "from outside" });
  await lead.post("/pool/claim", { pool_name: "billing", task: "login page" });
  for (const task of ["export"]) { await ops.post("/pool/claim", { pool_name: "billing", task }); await ops.post("/pool/unclaim", { pool_name: "billing", task, done: true }); }
  await ops.unregister();
  const before = await dev.wait(), joined = (await join(dev, "billing")).data, { already, ...rest } = joined;
  check("a join answers with purpose, members, claims and the last ten messages to all", already === false && Object.keys(rest).sort().join() === "claims,members,name,pool_id,purpose,recent,total" && rest.pool_id === id && rest.name === "billing" && rest.purpose === "Ship it");
  check("members with role and state, in the order in which they came", joined.members.map((member: any) => `${member.name} ${member.role} ${member.state}`).join() === "lead creator online,ops member offline,dev member online"
    && Object.keys(joined.members[0]).sort().join() === "id,last_seen,name,role,runtime,state,waker", JSON.stringify(joined.members));
  check("claims, open and done", joined.claims.map((claim: any) => `${claim.task} ${claim.owner_name} ${!!claim.done_at}`).join() === "login page lead false,export ops true" && Object.keys(joined.claims[0]).sort().join() === "claimed_at,done_at,owner_id,owner_name,task");
  check("messages in their order, without what went to one member and without notices", joined.total === 13 && joined.recent.map(({ body }: any) => body).join() === "b4,b5,b6,b7,b8,b9,b10,b11,b12,from outside", JSON.stringify(joined.recent.map(({ body }: any) => body)));
  check("they are an answer, not unread messages", (await inbox(dev)).length === 0 && (await dev.wait()).pools === before.pools + 1);
  const again = await context(dev, id);
  check("the same without a join, also by ID", JSON.stringify(again.data) === JSON.stringify(rest), JSON.stringify(again));
  check("as a text", contextText(again.data, dev.id).startsWith(`@billing. Purpose: "Ship it"\nMembers (3): lead/${lead.id} (creator), ops/${ops.id} (offline `) && contextText(again.data, dev.id).includes(`\nClaimed: "login page" by lead/${lead.id}\nDone: "export"\nEarlier messages, for background only (10 of 13):\n`), contextText(again.data, dev.id));
  await join(dev, "billing");
  check("a repeated join says that you are in", (await join(dev, "billing")).data.already === true);
  check("the command line sees it too", (await cli("/pool/context", { pool_name: "billing" })).data.members.length === 3);
  const guest = await broker.session("guest");
  check("nobody else", (await context(guest, "billing")).code === "not_a_member" && (await context(guest, "nowhere")).code === "pool_not_found");
  await guest.post("/pool/join", { pool_name: "billing" });
  const brief = await broker.session("once:1", { name: "brief" });
  await join(brief, "billing");
  broker.awake(50_000);
  for (const each of [lead, dev]) await each.heartbeat();
  const now = (await context(dev, "billing")).data.members.map(({ name }: any) => name).join();
  check("a session that has ended for good is no longer listed", now === "lead,ops,dev,guest", now);
  await guest.post("/pool/leave", { pool_name: "billing" });
  check("nor may a former member ask", (await context(guest, "billing")).code === "not_a_member");
  await ops.heartbeat();
}
{
  // A broker of 0.2.x did not note for whom a pool message was. With one recipient it may have been for that one only.
  const id = await pool("ancient", lead, dev, ops), old = (body: string, ...to: Session[]) => tx(() => insertMessage({ pool_id: id, from_id: lead.id, from_name: null, body, msg_type: "chat", to_id: null }, to.map((peer) => peer.id))).message_id;
  old("for both", dev, ops); old("perhaps for ops", ops); old("no recipient left");
  const brief = await broker.session("once:2");
  old("for one that is deleted", brief);
  run("DELETE FROM peers WHERE id = ?", brief.id);
  check("old messages that may have been for one member are left out, also when that one is deleted", (await context(dev, "ancient")).data.recent.map(({ body }: any) => body).join() === "for both" && (await context(dev, "ancient")).data.total === 1);
  await ops.post("/message/read", { message_ids: (await inbox(ops)).map(({ message_id }) => message_id) });
  await dev.post("/message/read", { message_ids: (await inbox(dev)).map(({ message_id }) => message_id) });
}

console.log("--- List of pools");
{
  const quiet = await pool("quiet", dev), empty = (await cli("/pool/create", { name: "empty" })).data.pool_id;
  await dev.post("/pool/claim", { pool_name: "billing", task: "tests" });
  await dev.post("/pool/claim", { pool_name: "billing", task: "docs" });
  await dev.post("/pool/unclaim", { pool_name: "billing", task: "docs", done: true });
  await dev.post("/pool/invite", { pool_name: "quiet", peers: ["ops"] });
  const mine = await info(dev), names = (pools: any[]) => pools.map(({ name }) => name).sort().join();
  check("mine: the open pools in which you are", names(mine) === "ancient,billing,quiet" && names(await info(dev, "mine")) === names(mine));
  const billing = mine.find(({ name }) => name === "billing"), first = mine.find(({ name }) => name === "quiet");
  check("with purpose, creator, members and your open claims", Object.keys(billing).sort().join() === "created_at,created_by,id,last_message_at,members,my_claims,name,purpose" && billing.purpose === "Ship it" && billing.created_by === lead.id
    && billing.members.length === 3 && billing.members[0].role === "creator" && billing.my_claims.join() === "tests", JSON.stringify(billing));
  check("the time of the last message; a notice is none", Date.parse(billing.last_message_at) > 0 && first.id === quiet && first.last_message_at === null);
  check("all: also those of others and without members", names(await info(dev, "all")) === "ancient,billing,empty,quiet" && (await info(ops, "all")).find(({ name }) => name === "billing").my_claims.length === 0);
  check("the command line is in none, and sees all", (await cli("/pool/info")).data.pools.length === 0 && names((await cli("/pool/info", { scope: "all" })).data.pools) === "ancient,billing,empty,quiet");
  check("another scope", (await dev.post("/pool/info", { scope: "some" })).code === "bad_request");
  const sleeper = await broker.session("sleeper");
  await pool("nightly", sleeper);
  await sleeper.unregister();
  check("pools whose members are all offline are left out", !names(await info(dev, "all")).includes("nightly") && (await info(sleeper)).length === 1);
  await cli("/pool/close", { pool_name: "empty" });
  check("so are closed ones", row(empty).status === "archived" && names(await info(dev, "all")) === "ancient,billing,quiet");
  check("the text", new RegExp(`^@quiet: 2 members, 2 online, no messages\\.$`, "m").test(results.pools(mine.concat(await info(dev)).slice(-1))), results.pools(await info(dev)));
}

console.log("--- Remove");
{
  const id = await pool("crew", lead, dev, ops), late = await broker.session("late");
  const no = await remove(dev, "crew", "ops");
  check("only the creator", no.code === "creator_only" && no.error === `Only the creator lead/${lead.id} can do this. Ask it, or ask your user.`, no.error);
  await dev.post("/pool/claim", { pool_name: "crew", task: "import" });
  const direct = await send(lead, "@crew/dev", "before"), parked = dev.wait({ cursor: (await dev.wait()).cursor, timeout_ms: 5_000 });
  const done = await remove(lead, "crew", `${dev.id}/dev`, { reason: "work\nis done" });
  check("the answer: who, how many there were, which tasks are free", JSON.stringify(done.data) === JSON.stringify({ freed_claims: ["import"], members: 3, peer: { id: dev.id, name: "dev" } })
    && results.remove("crew", done.data) === `Removed dev/${dev.id} from @crew. Its open claims are free again: "import".`, JSON.stringify(done));
  check("its open wait is answered", (await parked).changed === true);
  check("it gets one notice with the reason on one line", (await notices(dev, "pool_removed")).join() === `You were removed from pool crew by lead/${lead.id}. Reason: "work is done"`, (await notices(dev, "pool_removed")).join());
  check("which stops no tool call", (await dev.wait()).notices === 1);
  check("what was sent to it before still arrives", (await inbox(dev)).some(({ message_id }) => message_id === direct));
  check("the others hear nothing", (await inbox(ops)).every(({ pool_id }) => pool_id !== id));
  check("it is out", (await dev.post("/message/send", { to: "@crew", body: "x", urgency: "next" })).code === "not_a_member" && (await remove(dev, "crew", "ops")).code === "not_a_member");
  const back = await join(dev, "crew");
  check("and cannot come back by itself", back.code === "removed" && back.error === 'You were removed from "crew". A member must invite you again.', back.error);
  await dev.unregister();
  await dev.heartbeat();
  check("nor by a new connection", (await info(dev)).every(({ name }) => name !== "crew"));
  await ops.post("/pool/invite", { pool_name: "crew", peers: ["dev"] });
  check("only with an invite", (await info(dev)).some(({ name }) => name === "crew") && (await dev.post("/pool/leave", { pool_name: "crew" })).ok && (await join(dev, "crew")).ok);
  check("without a reason the notice has none", (await remove(lead, "crew", "dev")).ok && (await notices(dev, "pool_removed")).at(-1) === `You were removed from pool crew by lead/${lead.id}.`);
  check("somebody who is not in the pool", (await remove(lead, "crew", "late")).code === "target_not_a_member" && (await remove(lead, "crew", "nobody")).code === "peer_not_found" && (await remove(lead, "crew", undefined as never)).code === "bad_request");
  await ops.unregister();
  check("somebody offline", (await remove(lead, "crew", "ops")).ok);
  await ops.heartbeat();
  check("which stays out when it returns, and reads why", (await info(ops)).every(({ name }) => name !== "crew") && (await notices(ops, "pool_removed")).length === 1);
  await join(late, "crew");
  check("the command line may remove everybody", (await cli("/pool/remove", { pool_name: "crew", peer: "lead", reason: "" })).ok && (await notices(lead, "pool_removed")).join() === "You were removed from pool crew by cli.");
  check("without its creator every member is a manager", (await remove(late, "crew", "late")).data.members === 1);
  check("who names itself has left, without a notice; the last one ends the pool", (await inbox(late)).length === 0 && row(id).status === "archived" && get<{ removed_by: string | null }>("SELECT removed_by FROM pool_members WHERE pool_id = ? AND peer_id = ?", id, late.id)!.removed_by === null);
  check("then nothing is left to do", (await remove(late, "crew", "late")).code === "pool_ended");
}
{
  await pool("heirs", lead, dev, ops);
  await lead.post("/pool/leave", { pool_name: "heirs" });
  await join(lead, "heirs");
  check("a creator that left and came back is a member like the others, and so everybody is a manager", (await remove(dev, "heirs", "lead")).ok && (await close(ops, "heirs")).data.members === 2);
  const maker = await broker.session("once:3", { name: "maker" });
  await pool("orphans", maker, dev, ops);
  await maker.unregister();
  check("so is it if the creator cannot come back", (await remove(dev, "orphans", "ops")).ok);
  const away = await broker.session("away");
  await pool("waiting", away, dev);
  await away.unregister();
  check("but not while it is only offline", (await close(dev, "waiting")).code === "creator_only");
  await cli("/pool/close", { pool_name: "waiting" });
}

console.log("--- Close");
{
  const id = await pool("sprint", lead, dev, ops), away = await broker.session("absent"), gone = await broker.session("gone");
  for (const each of [away, gone]) await join(each, "sprint");
  const last = await send(lead, "@sprint", "the last word");
  await gone.post("/pool/leave", { pool_name: "sprint" });
  await dev.post("/pool/claim", { pool_name: "sprint", task: "import" });
  await away.unregister();
  check("only the creator", (await close(dev, "sprint")).code === "creator_only" && row(id).status === "active");
  const [parked, own] = await Promise.all([ops, lead].map(async (each) => { const { cursor } = await each.wait(); return { wait: each.wait({ cursor, timeout_ms: 1_000 }) }; }));
  const closed = await close(lead, "sprint", { reason: 'All "merged"' });
  check("the answer", JSON.stringify(closed.data) === '{"freed_claims":[],"members":4}' && results.close("sprint", closed.data) === "Closed @sprint (4 members).", JSON.stringify(closed));
  const text = `Pool sprint was closed by lead/${lead.id}. Reason: "All \\"merged\\""`;
  check("each member gets a notice, online or not", (await notices(dev, "pool_closed")).at(-1) === text && (await notices(ops, "pool_closed")).at(-1) === text && (await notices(away, "pool_closed")).join() === text, (await notices(dev, "pool_closed")).join());
  check("not whoever closed it or had left", (await notices(lead, "pool_closed")).every((body) => body !== text) && (await notices(gone, "pool_closed")).length === 0);
  check("open waits are answered, also that of whoever closed it", (await parked.wait).changed && (await own.wait).changed && (await info(ops)).every(({ name }) => name !== "sprint"));
  check("messages from before still arrive", (await inbox(away)).some(({ message_id }) => message_id === last));
  check("the pool has ended for everybody", (await join(dev, "sprint")).code === "pool_ended" && (await close(lead, "sprint")).code === "pool_ended" && (await dev.post("/pool/claim", { pool_name: "sprint", task: "x" })).code === "pool_ended" && (await context(dev, "sprint")).code === "pool_ended"
    && (await cli("/pool/invite", { pool_name: "sprint", peers: ["dev"] })).code === "pool_ended");
  await away.heartbeat();
  restoreAllMemberships();
  check("nobody reopens it by returning, nor does a start", row(id).status === "archived" && !all("SELECT 1 FROM pool_members WHERE pool_id = ? AND status = 'active'", id).length);
  check("its claims stay in the database", all("SELECT 1 FROM pool_claims WHERE pool_id = ?", id).length === 1);
  const next = (await dev.post("/pool/create", { name: "sprint" })).data;
  check("its name is free", next.replaced === id && next.pool_id !== id && row(id).name === `sprint~${id}` && (await context(dev, "sprint")).data.claims.length === 0);
  check("the command line closes any pool", (await cli("/pool/close", { pool_name: "sprint" })).data.members === 1 && (await notices(dev, "pool_closed")).at(-1) === "Pool sprint was closed by cli.");
}

console.log("--- What a broker of 0.2.x ended");
{
  const id = await pool("team", lead, dev), solo = await pool("solo", dev), out = await pool("out", lead, dev), shut = await pool("shut", lead, dev);
  await remove(lead, "out", "dev");
  await dev.unregister();
  await close(lead, "shut");
  const died = get<{ died_at: string }>("SELECT died_at FROM peers WHERE id = ?", dev.id)!.died_at;
  // Death ended the membership there and gave it that time, and an empty pool was archived.
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ? AND pool_id IN (?, ?, ?)", died, dev.id, id, solo, out);
  run("UPDATE pools SET status = 'archived' WHERE id = ?", solo);
  const mine = () => all<{ name: string }>("SELECT p.name FROM pool_members m JOIN pools p ON p.id = m.pool_id WHERE m.peer_id = ? AND m.status = 'active' AND p.id IN (?, ?, ?, ?) ORDER BY p.name", dev.id, id, solo, out, shut).map(({ name }) => name).join();
  const [first] = [mine(), restoreAllMemberships()];
  check("a start gives back what ended with the session: no removed member, no closed pool", first === "" && mine() === "solo,team" && row(solo).status === "active", mine());
  check("without a notice", (await inbox(lead)).every(({ body }) => !/reconnected|joined/.test(body)));
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ? AND pool_id IN (?, ?)", died, dev.id, id, solo);
  run("UPDATE pools SET status = 'archived' WHERE id = ?", solo);
  await dev.heartbeat();
  check("so does the return itself", mine() === "solo,team" && row(solo).status === "active" && row(shut).status === "archived");
  await dev.unregister();
  broker.clock.advance(7.5 * DAY_MS);
  await lead.heartbeat();
  check("a restored pool that sleeps for a week gives up its name like any other", (await lead.post("/pool/create", { name: "solo" })).data.replaced === solo);
  await dev.heartbeat();
  check("and does not come back", mine() === "team" && row(solo).name === `solo~${solo}` && row(solo).status === "archived");
  await dev.unregister();
  // After a rollback an old member could go back into the renamed pool, and its session could end there.
  run("UPDATE pool_members SET left_at = (SELECT died_at FROM peers WHERE id = peer_id) WHERE pool_id = ? AND peer_id = ?", solo, dev.id);
  restoreAllMemberships();
  await dev.heartbeat();
  check("not even if its last member was in it until its session ended", mine() === "team" && row(solo).status === "archived");
}
{
  // A broker is faster than a millisecond, and only the time tells what ended together with the session.
  const stamps: string[] = [];
  let kept = 0;
  for (let i = 0; i < 20; i++) {
    const quick = await broker.session(`quick-${i}`);
    await pool(`left-${i}`, quick, lead);
    await pool(`shut-${i}`, lead, quick);
    await Promise.all([quick.post("/pool/leave", { pool_name: `left-${i}` }), quick.unregister(), close(lead, `shut-${i}`)]);
    stamps.push(get<{ died_at: string }>("SELECT died_at FROM peers WHERE id = ?", quick.id)!.died_at, ...all<{ left_at: string }>("SELECT left_at FROM pool_members WHERE peer_id = ?", quick.id).map(({ left_at }) => left_at));
    await quick.heartbeat();
    kept += (await info(quick)).length;
  }
  check("leaving, closing and the end of a session never have the same time, so no pool comes back that was left or closed", new Set(stamps).size === 60 && kept === 0, `${new Set(stamps).size} of 60, ${kept} came back`);
  const brief = await broker.session("once:4", { name: "back" });
  await pool("over", lead, brief);
  await brief.unregister();   // It cannot come back, so its membership ends with it.
  await close(lead, "over");
  await brief.heartbeat();   // It does.
  check("nor one that was closed after the session had ended", (await info(brief)).length === 0 && (await context(lead, "over")).code === "pool_ended");
}
{
  const waker = await broker.session("ready"), old = await broker.session("older", {}, { old: true }), deaf = await broker.session("deaf");
  await pool("mixed", lead, waker, old, deaf);
  await waker.wait({ wakes: true });
  await deaf.wait();
  const sent = (await lead.post("/message/send", { to: "@mixed", body: "start", urgency: "now" })).data;
  check("the sender learns who cannot be started; about an old session nothing is known", results.send("@mixed", sent) === `Sent #${sent.message_id} to @mixed: 3 members. Idle members are started. No wake-up is ready for deaf/${deaf.id}; it may read this only at its next tool call or prompt.`, results.send("@mixed", sent));
}
check("times are stored as ISO text", all<{ left_at: string }>("SELECT left_at FROM pool_members WHERE left_at IS NOT NULL").every(({ left_at }) => left_at.length === iso().length));
await broker.close();
finish();
