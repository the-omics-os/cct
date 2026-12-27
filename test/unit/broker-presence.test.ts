// Leases, the awake clock, what is stored about them, and `waker`.
import { check, finish } from "../harness/check.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { all, get, meta, run, tx } = await import("../../broker/db.ts");
const { insertMessage } = await import("../../broker/messages.ts");
const { addMember } = await import("../../broker/pools.ts");
const { awayMs, isOnline, waker } = await import("../../broker/presence.ts");
const { findPeer } = await import("../../broker/peers.ts");
const peer = (id: string) => findPeer(id)!;

{
  const a = await broker.session("lease");
  broker.awake(44_500);
  check("online for 45 s after the last sign of life", isOnline(a.id) && awayMs(peer(a.id)) === 0);
  broker.awake(1_500);
  const away = awayMs(peer(a.id));
  check("offline afterwards; the time counts from the last sign of life", !isOnline(a.id) && away >= 46_000 && away < 47_000, String(away));
  broker.clock.advance(8 * 3_600_000);
  check("eight hours of sleep count as at most 10 s", awayMs(peer(a.id)) < away + 11_000, String(awayMs(peer(a.id))));
  const seen = peer(a.id).last_seen;
  await a.heartbeat();
  check("a heartbeat brings it back at once", isOnline(a.id) && awayMs(peer(a.id)) === 0 && peer(a.id).last_seen > seen);
  broker.clock.advance(8 * 3_600_000);
  check("a sleeping computer takes nobody offline", isOnline(a.id));
}
{
  check("away time of a peer that this broker never saw is wall time", awayMs({ id: "00000000", last_seen: new Date(broker.clock.now() - 90_000).toISOString() }) >= 90_000);
}
{
  const a = await broker.session("store");
  const rows = () => get<{ last_seen: string }>("SELECT last_seen FROM peer_connections WHERE peer_id = ?", a.id);
  const first = rows()!.last_seen;
  broker.awake(9_000);
  await a.heartbeat();
  check("signs of life are stored at most every 10 s", rows()!.last_seen === first && peer(a.id).last_seen === first);
  broker.awake(1_500);
  run("DELETE FROM peer_connections WHERE peer_id = ?", a.id);
  await a.heartbeat();
  check("after that they are, and a missing connection is added again", (rows()?.last_seen ?? "") > first && peer(a.id).last_seen > first);
  broker.awake(20_000);
  run("PRAGMA query_only = ON");
  const answer = await a.heartbeat();
  broker.awake(40_000);
  check("a database that cannot be written takes nobody offline", answer.ok && isOnline(a.id), answer.error);
  run("PRAGMA query_only = OFF");
}
{
  const old = await broker.session("waker", {}, { old: true });
  check("waker: null if all living connections are old", waker(old.id) === null);
  const next = await broker.session("waker");
  check("waker: false for a new one that never said it can wake", next.id === old.id && waker(old.id) === false);
  await next.wait({ wakes: true });
  check("waker: true after a wait with `wakes`, although that has ended", waker(old.id) === true);
  await next.heartbeat();
  check("waker: a heartbeat does not change it", waker(old.id) === true);
  await next.wait();
  check("waker: false as soon as a wait says so", waker(old.id) === false);
  await broker.post("/heartbeat", next.call, { old: true });
  check("the version of a connection is that of its latest sign of life", waker(old.id) === null);
  broker.awake(50_000);
  check("waker: false for an offline peer", waker(old.id) === false);
}
{
  const a = await broker.session("stored"), guest = await broker.session(null), online = await broker.session("online");
  tx(() => {
    run("INSERT INTO pools (id, name, created_by, created_at) VALUES ('p1', 'stored', ?, '2026-01-01T00:00:00.000Z')", a.id);
    for (const { id } of [a, guest, online]) addMember("p1", id);
    insertMessage({ pool_id: "p1", from_id: online.id, from_name: "x", body: "to all", msg_type: "chat", to_id: null }, [a.id]);
    insertMessage({ pool_id: "p1", from_id: online.id, from_name: "x", body: "to one", msg_type: "chat", to_id: a.id }, [a.id]);
  });
  broker.awake(50_000);
  await online.heartbeat();
  broker.housekeep();
  const member = (id: string) => get<{ status: string; left_at: string | null }>("SELECT status, left_at FROM pool_members WHERE peer_id = ?", id)!;
  check("offline is stored as dead, for a rollback", peer(a.id).status === "dead" && !!peer(a.id).died_at && peer(online.id).status === "active");
  check("the memberships of a peer that can come back stay", member(a.id).status === "active");
  check("those of one that cannot end with it", member(guest.id).status === "left" && member(guest.id).left_at === peer(guest.id).died_at);
  const bounced = all<{ bounced_at: string | null }>("SELECT bounced_at FROM message_recipients WHERE peer_id = ? ORDER BY message_id", a.id);
  check("unread broadcasts are marked as reported, a directed message is not", !!bounced[0].bounced_at && bounced[1].bounced_at === null);
  run("PRAGMA query_only = ON");
  const unwritten = await a.heartbeat();
  run("PRAGMA query_only = OFF");
  check("a heartbeat of a known peer succeeds even if its return cannot be stored", unwritten.ok && isOnline(a.id) && peer(a.id).status === "dead", unwritten.error);
  await a.heartbeat();
  check("a sign of life makes the row active again", peer(a.id).status === "active" && peer(a.id).died_at === null);
  await guest.heartbeat();
  check("a peer that comes back against expectation gets its membership back", member(guest.id).status === "active" && member(guest.id).left_at === null);
}
{
  await broker.session("sleeper");
  broker.clock.advance(2 * 86_400_000);
  await broker.session("sleeper");
  check("two days asleep change nothing", meta("identities_kept_until") === undefined);
  broker.clock.advance(4 * 86_400_000);
  await broker.session("sleeper");
  const until = Date.parse(meta("identities_kept_until") ?? "") - broker.clock.now();
  check("after four days asleep identities are kept for 7 days", Math.abs(until - 7 * 86_400_000) < 5_000, String(until));
}
await broker.close();
finish();
