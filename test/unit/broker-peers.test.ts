// Registration, session keys, coming back, adoption, and the list of peers.
import { check, finish } from "../harness/check.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { all, get, iso, run, tx } = await import("../../broker/db.ts");
const { addMember, endMembership } = await import("../../broker/pools.ts");
const { isOnline } = await import("../../broker/presence.ts");
const { findPeer } = await import("../../broker/peers.ts");
const peer = (id: string) => findPeer(id)!;
const OLD = { old: true };
const pool = (id: string, ...members: string[]) => tx(() => {
  run("INSERT INTO pools (id, name, created_by, created_at) VALUES (?, ?, 'x', ?)", id, `pool-${id}`, iso());
  for (const member of members) addMember(id, member);
});
const inPool = (id: string, member: string) => !!get("SELECT 1 FROM pool_members WHERE pool_id = ? AND peer_id = ? AND status = 'active'", id, member);

console.log("--- Registration");
{
  const a = await broker.session("K1"), { id, secret, name, resumed, was_old, broker_version, protocol } = a.registered;
  check("a new session gets an ID, a secret and its name", /^[0-9a-f]{8}$/.test(id) && /^[0-9a-f]{32}$/.test(secret) && name === "K1" && resumed === false && was_old === undefined);
  check("the answer names the broker", !!broker_version && protocol === 2);
  const b = await broker.session("K1", { name: "guess", name_is_explicit: false, cwd: "/other" });
  check("the same key is the same identity, also in another process", b.id === id && b.registered.secret === secret && b.registered.resumed === true);
  check("a name that nobody chose does not replace the old one", b.registered.name === "K1" && peer(id).cwd === "/other");
  check("a chosen name does", (await broker.session("K1", { name: "chosen" })).registered.name === "chosen" && peer(id).name === "chosen");
  check("another runtime with the same key is another session", (await broker.session("K1", { runtime: "os" })).id !== id);
  const c = await broker.session(null);
  check("a session without a key gets a name from its ID", c.registered.name === `peer-${c.id}`);
  for (const [field, value] of [["pid", undefined], ["pid", "7"], ["pid_start", undefined], ["cwd", 7], ["session_key", {}], ["name", ["x"]]] as const) {
    const answer = await broker.post("/register", { pid: 1, pid_start: "x", cwd: "/", [field]: value });
    check(`register refuses ${field}=${JSON.stringify(value)} and names the field`, answer.code === "bad_request" && answer.status === 200 && answer.error!.includes(`"${field}"`), JSON.stringify(answer));
  }
}

console.log("--- The two errors that end a server of 0.2.x");
{
  const a = await broker.session("errors");
  const wrong = await broker.post("/heartbeat", { ...a.call, peer_secret: "x" }), unknown = await broker.post("/heartbeat", { ...a.call, peer_id: "ffffffff" });
  check("wrong secret", wrong.error === "invalid peer_secret" && wrong.code === "bad_secret" && wrong.status === 200);
  check("unknown peer", unknown.error === "peer not found" && unknown.code === "peer_not_found" && unknown.status === 200);
  check("a secret is not optional", (await broker.post("/heartbeat", { peer_id: a.id })).code === "bad_secret");
  check("the secret of another peer does not help", (await broker.post("/heartbeat", { ...a.call, peer_secret: (await broker.session("other")).auth.peer_secret })).code === "bad_secret");
}

console.log("--- was_old");
{
  const old = await broker.session("U1", {}, OLD);
  await old.unregister();
  check("an old client is not told", old.registered.was_old === undefined && (await broker.session("U1", {}, OLD)).registered.was_old === undefined);
  const next = await broker.session("U1");
  check("the first new client after an old one is", next.id === old.id && next.registered.was_old === true);
  await next.unregister();
  check("the second is not, although the first said goodbye", (await broker.session("U1")).registered.was_old === undefined);
  await broker.session("U1", {}, OLD);
  check("after another old one it is told again", (await broker.session("U1")).registered.was_old === true);
}

console.log("--- Several keys");
{
  const a = await broker.session("A1"), other = await broker.session("A9");
  const added = await a.post("/peer/rekey", { session_key: "A2" });
  check("rekey adds a key", added.ok && added.data.added === true && added.data.id === a.id && added.data.name === "A1");
  check("a repeated rekey changes nothing", (await a.post("/peer/rekey", { session_key: "A2" })).data.added === false);
  check("both keys lead to the identity", (await broker.session("A1", { name: "A1" })).id === a.id && (await broker.session("A2", { name: "A1" })).id === a.id);
  check("the row keeps the key used last", peer(a.id).session_key === "A2");
  const refused = await a.post("/peer/rekey", { session_key: "A9" });
  check("a key of another identity is refused with its owner", refused.code === "key_in_use" && refused.status === 200 && refused.details.id === other.id && refused.details.name === "A9" && peer(a.id).session_key === "A2");
  for (const key of ["", "once:0123", "codex-host:5", "os-host:5", "grok-host:5", undefined]) check(`rekey refuses ${JSON.stringify(key)}`, (await a.post("/peer/rekey", { session_key: key })).code === "bad_request");
  await a.unregister();
  run("UPDATE peers SET status = 'dead', died_at = ? WHERE id = ?", iso(), a.id);
  check("rekey brings an offline peer back", (await a.post("/peer/rekey", { session_key: "A3" })).ok && peer(a.id).status === "active" && isOnline(a.id));

  // A rollback: 0.2.10 knows only the last key, so it makes a new row for an earlier one.
  const second = await broker.session("rollback");
  run("DELETE FROM peer_keys WHERE peer_id = ?", second.id);
  run("UPDATE peers SET session_key = 'A1' WHERE id = ?", second.id);
  check("a second row with a key never takes it over", (await broker.session("A1", { name: "A1" })).id === a.id);
  const lone = await broker.session("L1");
  run("DELETE FROM peer_keys WHERE peer_id = ?", lone.id);
  check("a row from before 0.3.0 is found by its own key, which is then kept", (await broker.session("L1")).id === lone.id
    && all("SELECT 1 FROM peer_keys WHERE peer_id = ?", lone.id).length === 1);
}
{
  const once = `once:${"a".repeat(32)}`, a = await broker.session(once);
  check("a key that ends with its process is no lasting key", all("SELECT 1 FROM peer_keys WHERE peer_id = ?", a.id).length === 0 && peer(a.id).session_key === once);
  await a.post("/peer/rekey", { session_key: "now-known" });
  check("and gives way to a lasting one", peer(a.id).session_key === "now-known");
}

console.log("--- Coming and going");
{
  const a = await broker.session("P1"), b = await broker.session("P1");
  pool("p1", a.id);
  const first = await a.unregister();
  check("one of two processes leaves: the peer stays", first.data.unregistered === false && first.data.connections_remaining === 1 && isOnline(a.id) && peer(a.id).status === "active");
  const last = await b.unregister();
  check("the last one leaves: offline at once, still a member", last.data.unregistered === true && last.data.connections_remaining === 0 && !isOnline(a.id) && peer(a.id).status === "dead" && inPool("p1", a.id));
  check("its connections are gone", all("SELECT 1 FROM peer_connections WHERE peer_id = ?", a.id).length === 0);
  const kept = await broker.session("P9"), ended = await broker.session("P9");
  await ended.unregister();
  await kept.post("/peer/rekey", { session_key: "P9-2" });
  check("a rekey does not bring back the process that has ended", (await kept.unregister()).data.connections_remaining === 0 && !isOnline(kept.id));
  // What a broker of 0.2.x leaves behind: death ended the membership, and the empty pool was archived.
  const died = peer(a.id).died_at!;
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ?", died, a.id);
  run("UPDATE pools SET status = 'archived' WHERE id = 'p1'");
  check("a heartbeat of a known peer always succeeds", (await a.heartbeat()).data.acknowledged === true && isOnline(a.id));
  check("and gives back the membership and the pool that ended with the peer", inPool("p1", a.id) && get<{ status: string }>("SELECT status FROM pools WHERE id = 'p1'")!.status === "active");

  await a.unregister();
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ?", peer(a.id).died_at, a.id);
  const next = await broker.session("P1");
  check("so does a registration", inPool("p1", a.id) && peer(a.id).status === "active" && peer(a.id).died_at === null);
  await next.unregister();
  await a.heartbeat();

  tx(() => endMembership(a.id, "p1"));
  broker.clock.advance(10);
  await a.unregister();
  await a.heartbeat();
  check("a pool that it left stays left", !inPool("p1", a.id) && get<{ status: string }>("SELECT status FROM pools WHERE id = 'p1'")!.status === "archived");
  const removed = await broker.session("P2");
  pool("p2", removed.id, a.id);
  await removed.unregister();
  run("UPDATE pool_members SET status = 'left', left_at = ?, removed_by = ? WHERE peer_id = ?", peer(removed.id).died_at, a.id, removed.id);
  await removed.heartbeat();
  check("a removed member does not come back by itself", !inPool("p2", removed.id));
  const renamed = await broker.session("P3");
  pool("p3", renamed.id);
  await renamed.unregister();
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ?", peer(renamed.id).died_at, renamed.id);
  run("UPDATE pools SET status = 'archived', name = 'pool~p3' WHERE id = 'p3'");
  await renamed.heartbeat();
  check("a pool whose name was given away does not reopen", !inPool("p3", renamed.id) && get<{ status: string }>("SELECT status FROM pools WHERE id = 'p3'")!.status === "archived");
}

console.log("--- Old servers of one host process");
{
  const host = { runtime: "codex", host_pid: 900_001, host_pid_start: "h" };
  const weak = await broker.session("codex-host:900001", { ...host, name: "cx" }, OLD);
  const strong = await broker.session("codex-root:T1", { ...host, name_is_explicit: false }, OLD);
  check("a server that knows only the process joins the session of that process", strong.id === weak.id && peer(weak.id).session_key === "codex-root:T1");
  const third = await broker.session("codex-host:900001b", { ...host, name_is_explicit: false }, OLD);
  check("also the other way round, and the lasting key stays", third.id === weak.id && peer(weak.id).session_key === "codex-root:T1");
  check("two sessions with keys of their own stay two", (await broker.session("codex-root:T2", host, OLD)).id !== weak.id);
  check("another start time is another process", (await broker.session("codex-host:x", { ...host, host_pid_start: "later" }, OLD)).id !== weak.id);
  check("a new client is never put into the identity of an old one", (await broker.session("once:1", host)).id !== weak.id);
  check("a Claude session is not adopted", (await broker.session(null, { ...host, runtime: "claude" }, OLD)).id !== (await broker.session(null, { ...host, runtime: "claude" }, OLD)).id);
  broker.awake(50_000);
  check("an offline identity is not adopted", (await broker.session("codex-host:900001-2", { ...host, name: "late" }, OLD)).registered.resumed === false);
}

console.log("--- List");
{
  broker.awake(60_000);
  const me = await broker.session("me"), friend = await broker.session("friend"), stranger = await broker.session("stranger"), guest = await broker.session(null, { name: "guest" });
  const online = await broker.session("online", { git_branch: "main" });
  pool("list", me.id, friend.id, guest.id);
  pool("else", stranger.id);
  await online.post("/set-summary", { summary: "Works on the list" });
  for (const each of [friend, stranger, guest]) await each.unregister();
  tx(() => addMember("list", guest.id));   // Until the next look at the stored states a peer that has ended can still be a member.
  const list = (await me.post("/peer/list")).data.peers, ids = list.map((entry: any) => entry.id);
  check("all online peers, then the offline ones of my pools", ids.length === 3 && ids.slice(0, 2).sort().join() === [me.id, online.id].sort().join() && ids[2] === friend.id, JSON.stringify(list));
  const entry = list.find((each: any) => each.id === online.id);
  check("an entry has the fields of the interface and no secret", Object.keys(entry).sort().join() === "cwd,git_branch,id,last_seen,name,pools,runtime,state,summary,waker"
    && entry.state === "online" && entry.summary === "Works on the list" && entry.git_branch === "main" && list[2].state === "offline" && list[2].pools.join() === "pool-list");
  const all = (await broker.post("/peer/list", { peer_id: "cli" })).data.peers.map((each: any) => each.id);
  check("the command line sees the offline members of every open pool", all.includes(stranger.id) && all.includes(friend.id) && !all.includes(guest.id));
}
await broker.close();
finish();
