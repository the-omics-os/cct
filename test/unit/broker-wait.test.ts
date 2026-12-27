// POST /message/wait: the cursor, parked requests, and what they answer.
import { EventEmitter } from "node:events";
import http, { type ServerResponse } from "node:http";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { get, all, iso, run, tx } = await import("../../broker/db.ts");
const { insertMessage, markRead } = await import("../../broker/messages.ts");
const { addMember, endMembership } = await import("../../broker/pools.ts");
const { isOnline } = await import("../../broker/presence.ts");
const { cursorOf, openWaits } = await import("../../broker/wait.ts");

const from = await broker.session("sender");
const send = (to: string[], o: { pool?: string; type?: string; urgency?: "now" | "next"; from_id?: string; directed?: boolean; old?: boolean } = {}) => tx(() => insertMessage({
  pool_id: o.pool ?? null, from_id: o.from_id ?? from.id, from_name: o.old ? null : "sender", body: "x", msg_type: o.type ?? "chat",
  to_id: o.old ? null : o.pool && !o.directed ? null : to[0], urgency: o.urgency,
}, to)).message_id;
const pool = (id: string, ...members: string[]) => tx(() => {
  run("INSERT INTO pools (id, name, created_by, created_at) VALUES (?, ?, 'x', ?)", id, `pool-${id}`, iso());
  for (const member of members) addMember(id, member);
});
const parked = (count: number) => until(`${count} parked waits`, () => openWaits() === count);
/** Resolves with the answer and how long it took. */
const timed = async (answer: Promise<any>) => { const began = performance.now(); return { data: await answer, ms: performance.now() - began }; };

console.log("--- Cursor");
{
  const me = await broker.session("cursor");
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return (seed >> 8) % n; };
  for (const id of ["a", "b", "c"]) pool(id, from.id);
  const truth = () => `${all<{ id: number }>("SELECT message_id AS id FROM message_recipients WHERE peer_id = ? AND read_at IS NULL ORDER BY 1", me.id).map(({ id }) => id)}|`
    + get<{ n: number }>("SELECT COUNT(*) AS n FROM pool_members m JOIN pools p ON p.id = m.pool_id WHERE m.peer_id = ? AND m.status = 'active' AND p.status = 'active'", me.id)!.n;
  const states = new Map<string, string>(), cursors = new Map<string, string>();
  let wrong = 0, needless = 0;
  for (let i = 0; i < 3_000; i++) {
    const at = ["a", "b", "c"][random(3)], what = random(100);
    if (what < 35) send([me.id]);
    else if (what < 55) send([me.id], { pool: at });
    else if (what < 85) { const ids = all<{ id: number }>("SELECT message_id AS id FROM message_recipients WHERE peer_id = ? AND read_at IS NULL", me.id).map(({ id }) => id).filter(() => random(3)); tx(() => markRead(me.id, ids)); }
    else if (what < 90) tx(() => markRead(me.id, [], [{ pool_id: at, last_id: i }]));
    else tx(() => { if (!addMember(at, me.id)) endMembership(me.id, at); });
    const cursor = cursorOf(me.id), state = truth();
    if ((states.get(cursor) ?? state) !== state) wrong++;
    if ((cursors.get(state) ?? cursor) !== cursor) needless++;
    states.set(cursor, state);
    cursors.set(state, cursor);
  }
  check("one cursor names one state, and one state has one cursor", !wrong && !needless && states.size > 1_000, `${wrong} wrong, ${needless} needless, ${states.size} states`);
  check("its form", /^1\.\d+\.\d+\.\d$/.test(cursorOf(me.id)), cursorOf(me.id));
  for (const id of ["a", "b", "c"]) tx(() => endMembership(me.id, id));
}

console.log("--- Answers");
{
  const me = await broker.session("answers");
  pool("q", me.id, from.id);
  const first = await me.wait({ timeout_ms: 5_000 });
  check("without a cursor the answer comes at once", first.changed === true && first.unread.total === 0 && first.pools === 1 && first.items.length === 0 && first.notices === 0);
  const quiet = await timed(me.wait({ cursor: first.cursor, timeout_ms: 300 }));
  check("with the current cursor the wait lasts its whole time", quiet.data.changed === false && quiet.data.cursor === first.cursor && quiet.ms >= 290, `${quiet.ms} ms`);

  const wait = timed(me.wait({ cursor: first.cursor, timeout_ms: 5_000 }));
  await parked(1);
  const dm = send([me.id], { urgency: "now" }), { data, ms } = await wait;
  check("a message answers it at once", data.changed === true && ms < 1_000, `${ms} ms`);
  check("the item says what a session needs to decide, and nothing of the text", JSON.stringify(data.items) === JSON.stringify([{ message_id: dm, pool_id: null, from_id: from.id, msg_type: "chat", urgency: "now", to_id: me.id, to_you: true }]), JSON.stringify(data.items));

  const cast = send([me.id], { pool: "q" }), old = send([me.id], { old: true });
  send([me.id], { from_id: "system", type: "bounce" });
  send([me.id], { type: "service_event" });
  const all = await me.wait();
  check("by pool, with its name", JSON.stringify(all.unread) === JSON.stringify({ total: 3, by_pool: [{ pool_id: null, pool_name: null, count: 2 }, { pool_id: "q", pool_name: "pool-q", count: 1 }] }), JSON.stringify(all.unread));
  check("notices and service events are only counted", all.notices === 2 && all.items.map((item: any) => item.message_id).join() === [dm, cast, old].join());
  check("a direct message from before 0.3.0 is to you", all.items[2].to_id === me.id && all.items[2].to_you === true && all.items[1].to_you === false && all.items[1].to_id === null);

  const reading = timed(me.wait({ cursor: all.cursor, timeout_ms: 5_000 }));
  await parked(1);
  tx(() => markRead(me.id, [dm]));
  check("so does a message that was read elsewhere", (await reading).data.unread.total === 2);
  const leaving = timed(me.wait({ cursor: (await me.wait()).cursor, timeout_ms: 5_000 }));
  await parked(1);
  tx(() => endMembership(me.id, "q"));
  check("so does the end of a membership", (await leaving).data.pools === 0);
  const still = me.wait({ cursor: (await me.wait()).cursor, timeout_ms: 400 });
  await parked(1);
  await me.post("/peer/rekey", { session_key: "answers-2" });
  tx(() => endMembership(from.id, "q"));
  check("a rekey and what others do does not", (await still).changed === false);
  for (let i = 0; i < 120; i++) send([me.id]);
  const many = await me.wait();
  check("at most the newest 100 items, ascending", many.items.length === 100 && many.unread.total === 122 && many.items[0].message_id === many.items[99].message_id - 99);
}

console.log("--- Handed over, not yet confirmed");
{
  const me = await broker.session("exclude");
  pool("e", me.id, from.id);
  pool("f", me.id, from.id);
  const low = send([me.id], { pool: "e" }), directed = send([me.id], { pool: "e", directed: true }), shown = send([me.id], { pool: "e" }), late = send([me.id], { pool: "e" }), other = send([me.id], { pool: "f" });
  const plain = await me.wait(), held = await me.wait({ exclude_ids: [shown] });
  check("an excluded broadcast takes the older ones of its pool with it", held.items.map((item: any) => item.message_id).join() === [directed, late, other].join() && held.unread.total === 3, `${low}: ${JSON.stringify(held.items)}`);
  check("the cursor stays the same", held.cursor === plain.cursor);
  check("a directed message hides nothing", (await me.wait({ exclude_ids: [directed] })).unread.total === 4);
  const before = send([me.id], { pool: "f", old: true });
  check("a pool message of an old broker may have been directed, so it is not hidden", (await me.wait({ exclude_ids: [send([me.id], { pool: "f" })] })).items.some((item: any) => item.message_id === before));
  for (const exclude_ids of [["1"], 7, Array(501).fill(1)]) check(`exclude_ids ${JSON.stringify(exclude_ids).slice(0, 20)} is refused`, (await me.post("/message/wait", { exclude_ids })).code === "bad_request");
  check("a wait names its connection", (await broker.post("/message/wait", me.auth)).code === "bad_request");
}

console.log("--- Limits, connections, presence");
{
  const me = await broker.session("limits"), { cursor } = await me.wait(), agent = new http.Agent({ keepAlive: true });
  const body = (extra: object) => JSON.stringify({ ...me.call, cursor, timeout_ms: 5_000, ...extra });
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${broker.token}`, "X-CCT-Version": "0.3.0" };
  const open = (extra = {}, through: http.Agent | false = false) => {
    const req = http.request(`${broker.url}/message/wait`, { method: "POST", headers, agent: through });
    const answer = new Promise<any>((ok) => { req.on("error", () => ok(null)).on("response", (res) => { let text = ""; res.on("data", (data) => { text += data; }).on("end", () => ok({ status: res.statusCode, ...JSON.parse(text) })); }); });
    req.end(body(extra));
    return { req, answer };
  };
  const eight = Array.from({ length: 8 }, () => open());
  await parked(8);
  const ninth = await open().answer;
  check("the ninth open wait of a peer is refused with 429", ninth.status === 429 && ninth.code === "too_many_waits");
  const { cursor: theirs } = await from.wait(), other = from.wait({ cursor: theirs, timeout_ms: 50 });
  check("another peer is not concerned", (await other).changed === false);
  broker.awake(120_000);
  check("a peer with an open wait is online, however long it is silent", isOnline(me.id));
  for (const { req } of eight) req.destroy();
  await parked(0);
  check("clients that vanish leave no wait behind, and the peer is online for one more lease", openWaits() === 0 && isOnline(me.id));
  broker.awake(50_000);
  check("then it is offline", !isOnline(me.id));

  // The connection of a finished wait closes while a newer wait of the same peer is open.
  const second = new http.Agent({ keepAlive: true });
  check("a first wait ends by its time", (await open({ timeout_ms: 50 }, agent).answer).data.changed === false);
  const newer = open({ timeout_ms: 3_000 }, second), began = performance.now();
  await parked(1);
  agent.destroy();
  await sleep(50);
  send([me.id]);
  const late = await newer.answer;
  check("a late close of the first connection does not lose the second wait", late.data.changed === true && performance.now() - began < 1_000, `${performance.now() - began} ms`);
  second.destroy();

  const now = (await me.wait()).cursor, going = me.wait({ cursor: now, timeout_ms: 5_000 });
  await parked(1);
  await me.unregister();
  send([me.id]);
  await going;
  check("the end of a wait does not bring a peer back that has said goodbye", !isOnline(me.id));
}
{
  // Called without HTTP, because 2,000 waits would need as many connections.
  const { wait } = await import("../../broker/wait.ts"), many = await Promise.all(Array.from({ length: 251 }, (_, i) => broker.session(`many-${i}`)));
  const real = globalThis.setTimeout, times = new Set<unknown>();
  globalThis.setTimeout = ((work: () => void, ms?: number) => { times.add(ms); return real(work, ms); }) as typeof setTimeout;
  const res = () => Object.assign(new EventEmitter(), { destroyed: false }) as unknown as ServerResponse;
  const open = async ({ id, call }: (typeof many)[number]) => { const one = res(); return { one, answer: wait({ ...call, cursor: cursorOf(id), timeout_ms: 9_000_000 }, { trusted: true, version: "0.3.0", res: one }) }; };
  const waits = [];
  for (const peer of many.slice(0, 250)) for (let i = 0; i < 8; i++) waits.push(await open(peer));
  globalThis.setTimeout = real;
  check("the broker holds a wait for 55 s at most", [...times].join() === "55000", [...times].join());
  const { answer } = await open(many[250]), refused = await answer.then(() => null, (error) => error);
  check("and 2,000 of them in total", openWaits() === 2_000 && refused?.status === 429 && refused.code === "too_many_waits", `${openWaits()} ${refused}`);
  for (const { one } of waits) one.emit("close");
  await Promise.all(waits.map(({ answer }) => answer));
  check("which leave nothing behind", openWaits() === 0);
}
await broker.close();
finish();
