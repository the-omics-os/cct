// Create, join, invite and leave: who may do what, names that are used again, and that forming a pool wakes nobody.
import { check, finish } from "../harness/check.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), DAY_MS = 86_400_000;
const { all, get, tx } = await import("../../broker/db.ts");
const { endMembership } = await import("../../broker/pools.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const cli = (path: string, body: object, token = true) => broker.post(path, { peer_id: "cli", ...body }, token ? {} : { headers: { Authorization: "" } });
const row = (id: string) => get<{ name: string; status: string; created_by: string; purpose: string; metadata: string }>("SELECT * FROM pools WHERE id = ?", id)!;
const active = (id: string) => all<{ peer_id: string }>("SELECT peer_id FROM pool_members WHERE pool_id = ? AND status = 'active' ORDER BY joined_at", id).map(({ peer_id }) => peer_id);
const role = (id: string, peer: Session) => get<{ role: string }>("SELECT role FROM pool_members WHERE pool_id = ? AND peer_id = ?", id, peer.id)?.role;
const inbox = async (peer: Session) => (await peer.post("/message/inbox")).data.messages;
const create = (peer: Session, name: string, fields: object = {}) => peer.post("/pool/create", { name, ...fields });
const join = (peer: Session, pool_name: string) => peer.post("/pool/join", { pool_name });
const leave = (peer: Session, pool_name: string) => peer.post("/pool/leave", { pool_name });
const invite = (peer: Session, pool_name: string, ...peers: unknown[]) => peer.post("/pool/invite", { pool_name, peers });
const lead = await broker.session("lead"), dev = await broker.session("dev"), ops = await broker.session("ops");

console.log("--- Create");
{
  const made = await create(lead, "billing", { purpose: "Ship it" }), id = made.data.pool_id;
  check("the creator is its first member", /^[0-9a-f]{8}$/.test(id) && made.data.name === "billing" && !("replaced" in made.data) && active(id).join() === lead.id && role(id, lead) === "creator" && row(id).purpose === "Ship it" && row(id).created_by === lead.id);
  await join(dev, "billing");
  const taken = await create(ops, "billing");
  check("a name that is in use is refused, with the size of that pool", taken.code === "pool_exists" && /\(2 members, 2 online\).*"billing-2"/.test(taken.error!), taken.error);
  for (const name of ["", "-a", "a b", "a/b", "@a", "ä", "x".repeat(65)]) {
    const answer = await create(ops, name);
    check(`the name ${JSON.stringify(name).slice(0, 12)} is refused, with a valid one`, answer.code === "bad_pool_name" && /Try "[A-Za-z0-9][\w.-]*"/.test(answer.error!), answer.error);
  }
  check("no name at all", (await create(ops, undefined as never)).code === "bad_request");
  check("64 characters are allowed", (await create(ops, `A${".".repeat(63)}`)).ok);
  const own = await cli("/pool/create", { name: "from-cli" });
  check("the command line creates a pool without members", own.ok && active(own.data.pool_id).length === 0 && row(own.data.pool_id).created_by === "cli");
  check("but only with a token", (await cli("/pool/create", { name: "nobody" }, false)).code === "peer_not_found");
}

console.log("--- Join and leave");
{
  const quiet = ops.wait({ cursor: (await ops.wait()).cursor, timeout_ms: 5_000 }), first = await join(ops, "billing");
  check("a join answers the open wait of the same session", (await quiet).changed === true && (await quiet).pools === 2, JSON.stringify(await quiet));
  check("join by name", first.data.already === false && first.data.name === "billing" && first.data.purpose === "Ship it" && active(first.data.pool_id).length === 3 && role(first.data.pool_id, ops) === "member");
  check("twice is a success", (await join(ops, first.data.pool_id)).data.already === true);
  check("nobody gets a message about it", (await inbox(lead)).length + (await inbox(dev)).length + (await inbox(ops)).length === 0);
  check("a pool that does not exist", (await join(ops, "nowhere")).code === "pool_not_found" && (await leave(ops, "nowhere")).code === "pool_not_found");
  const { cursor } = await ops.wait(), parked = ops.wait({ cursor, timeout_ms: 5_000 }), left = await leave(ops, "billing");
  check("leave says how many there were", left.data.members === 3 && left.data.freed_claims.length === 0 && active(first.data.pool_id).length === 2);
  check("and answers the wait of whoever left", (await parked).pools === 1 && (await parked).changed);
  check("then it is no member", (await leave(ops, "billing")).code === "not_a_member" && (await ops.post("/message/send", { to: "@billing", body: "x", urgency: "next" })).code === "not_a_member");
  await leave(lead, "billing");
  await join(lead, "billing");
  check("a creator that left returns as a member like the others", role(first.data.pool_id, lead) === "member");
  tx(() => endMembership(ops.id, first.data.pool_id));
  await join(ops, "billing");
  tx(() => endMembership(ops.id, first.data.pool_id, { removedBy: lead.id }));
  check("whoever was removed cannot join", (await join(ops, "billing")).code === "removed");
  check("until somebody invites it", (await invite(lead, "billing", "ops")).data.targets[0].result === "added" && (await leave(ops, "billing")).ok && (await join(ops, "billing")).ok);
}

console.log("--- Invite");
{
  const away = await broker.session("away"), twin1 = await broker.session("t1", { name: "twin" }), twin2 = await broker.session("t2", { name: "twin" }), ended = await broker.session(null, { name: "ended" });
  await away.unregister();
  await ended.unregister();
  await create(lead, "crew", { purpose: 'Say "hello"\nand work' });
  const answer = await invite(lead, "crew", "dev", dev.id, "away", "twin", "ended", "nobody", `ops/${ops.id}`), { targets, members } = answer.data;
  check("each name gets its own answer", targets.map((target: any) => target.result).join() === "added,already,added,ambiguous,not_found,not_found,added" && members === 4, JSON.stringify(answer));
  check("with the peer it found", targets[0].query === "dev" && targets[0].id === dev.id && targets[0].name === "dev" && targets[0].state === "online" && targets[2].state === "offline" && !!targets[2].last_seen && !("id" in targets[3]));
  const [notice, ...others] = await inbox(dev);
  check("the invited agent gets one notice", others.length === 0 && notice.msg_type === "pool_invite" && notice.from_id === "system" && notice.pool_name === "crew" && notice.to_you && notice.urgency === null
    && notice.body === `You were added to pool crew by lead/${lead.id}. Purpose: "Say \\"hello\\" and work"`, notice.body);
  const wait = await dev.wait();
  check("which refuses no tool call and wakes nobody", wait.unread.total === 0 && wait.items.length === 0 && wait.notices === 1);
  check("the others hear nothing", (await inbox(lead)).length === 0);
  check("whoever is not in the pool cannot invite", (await invite(twin1, "crew", "twin")).code === "not_a_member" && (await invite(twin1, "crew", "nobody")).code === "not_a_member");
  check("the command line can", (await cli("/pool/invite", { pool_name: "crew", peers: [twin2.id] })).data.members === 5 && (await inbox(twin2))[0].body.startsWith("You were added to pool crew by cli."));
  for (const peers of [[], [5], "dev", Array(21).fill("dev")]) check(`peers: ${JSON.stringify(peers).slice(0, 12)} is refused`, (await lead.post("/pool/invite", { pool_name: "crew", peers })).code === "bad_request");
}

console.log("--- A name that is used again");
{
  const old = (await create(lead, "review")).data.pool_id;
  await join(ops, "review");
  await lead.post("/message/send", { to: "@review", body: "team one", urgency: "next" });
  await leave(ops, "review");
  const leftAt = () => get<{ left_at: string }>("SELECT left_at FROM pool_members WHERE pool_id = ? AND peer_id = ?", old, ops.id)!.left_at, before = leftAt();
  await leave(lead, "review");
  check("the last member closes the pool", row(old).status === "archived");
  const late = await join(ops, "review");
  check("an ended pool cannot be joined", late.code === "pool_ended" && /Create a pool with this name/.test(late.error!) && (await invite(lead, "review", "dev")).code === "pool_ended" && (await leave(lead, "review")).code === "pool_ended");
  broker.clock.advance(10);
  const next = (await create(dev, "review")).data;
  check("a new pool of that name is another pool", next.pool_id !== old && next.replaced === old && active(next.pool_id).join() === dev.id && row(old).name === `review~${old}` && row(old).status === "archived");
  check("a member that had left keeps the time until which it may read", leftAt() === before);
  check("the old one is found by its ID, and is over", (await join(ops, old)).code === "pool_ended");
  check("nobody takes over an ID with a name", (await create(dev, old)).ok && (await join(ops, old)).code === "pool_ended");
}
{
  const sleeper = await broker.session("sleeper"), old = (await create(sleeper, "nightly")).data.pool_id;
  await sleeper.unregister();
  const sleeping = async (days: number) => { broker.clock.advance(days * DAY_MS); await lead.heartbeat(); return create(lead, "nightly"); };
  check("a pool whose members are all offline keeps its name for a week", (await sleeping(6.9)).code === "pool_exists" && active(old).length === 1);
  await lead.post("/pool/leave", { pool_name: "crew" });
  await cli("/message/send", { to: "@nightly", body: "still in use" });
  check("counted from its last message", (await sleeping(6.9)).code === "pool_exists");
  await cli("/pool/invite", { pool_name: "nightly", peers: ["dev"] });
  await dev.unregister();
  check("a notice is a message too: a pool with a member invited yesterday is not given away", (await sleeping(6.9)).code === "pool_exists" && active(old).length === 2);
  const taken = await sleeping(0.2);
  check("then somebody else can have it", taken.data?.replaced === old && row(old).status === "archived" && active(old).length === 0, JSON.stringify(taken));
  await sleeper.heartbeat();
  check("and its member does not reopen it", row(old).status === "archived" && (await sleeper.wait()).pools === 0);
  const other = await broker.session("other");
  await create(other, "awake");
  broker.clock.advance(8 * DAY_MS);
  for (const each of [other, lead]) await each.heartbeat();
  check("a pool with somebody online keeps its name for ever", (await create(lead, "awake")).code === "pool_exists");
}

console.log("--- Metadata of the browser service");
{
  const pool = (await create(lead, "browser")).data.pool_id, set = (fields: object) => lead.post("/pool/update-metadata", { pool_name: "browser", ...fields });
  check("is stored as it comes", (await set({ metadata: '{"tab":1}' })).data.updated === true && row(pool).metadata === '{"tab":1}');
  check("and reset without a value", (await set({})).ok && row(pool).metadata === "{}");
  check("only for an open pool and with a secret", (await lead.post("/pool/update-metadata", { pool_name: "nowhere" })).code === "pool_not_found" && (await broker.post("/pool/update-metadata", { peer_id: lead.id, pool_name: "browser" })).code === "bad_secret");
}
{
  // Forming a pool of 8 took 35 messages that refused tool calls; only the invites are left.
  const members = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => broker.session(`m${n}`))), before = get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")!.n;
  await create(lead, "eight");
  await invite(lead, "eight", ...members.map(({ id }) => id));
  const waits = await Promise.all(members.map((member) => member.wait()));
  check("a pool of 8: 7 notices, no message that stops or wakes anybody", get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")!.n - before === 7 && waits.every((wait) => wait.unread.total === 0 && wait.notices === 1));
}
await broker.close();
finish();
