// Claims: one owner for a task, who may take it over and when, and what happens to them when their owner goes.
import { check, finish } from "../harness/check.ts";
import { results } from "../../shared/message-text.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), MINUTE = 60_000;
const { all, get, iso, run, tx } = await import("../../broker/db.ts");
const { restoreAllMemberships } = await import("../../broker/pools.ts");
type Session = Awaited<ReturnType<typeof broker.session>>;
const claim = (peer: Session, task: unknown, fields: object = {}) => peer.post("/pool/claim", { pool_name: "team", task, ...fields });
const unclaim = (peer: Session, task: unknown, fields: object = {}) => peer.post("/pool/unclaim", { pool_name: "team", task, ...fields });
const rows = () => all<{ task: string; owner_id: string; done_at: string | null }>("SELECT task, owner_id, done_at FROM pool_claims ORDER BY claimed_at, rowid");
const open = () => rows().filter(({ done_at }) => !done_at).map(({ task }) => task).join();
const inbox = async (peer: Session) => (await peer.post("/message/inbox", { limit: 200 })).data.messages as any[];
/** Time in which only these stay online. */
const pass = async (ms: number, ...here: Session[]) => { for (; ms > 0; ms -= 30_000) { broker.awake(Math.min(ms, 30_000)); for (const each of here) await each.heartbeat(); broker.housekeep(); } };

const lead = await broker.session("lead"), dev = await broker.session("dev"), ops = await broker.session("ops");
const team = (await lead.post("/pool/create", { name: "team" })).data.pool_id as string;
for (const each of [dev, ops]) await each.post("/pool/join", { pool_name: "team" });

console.log("--- Claim");
{
  const first = await claim(lead, "  Login page "), { claimed_at, owner_last_seen, ...rest } = first.data;
  check("a free task", JSON.stringify(rest) === JSON.stringify({ task: "Login page", owner_id: lead.id, done_at: null, claimed: true, new: true, takeover_allowed: false, owner_name: "lead", owner_state: "online", others: [] })
    && Date.parse(claimed_at) > 0 && Date.parse(owner_last_seen) > 0, JSON.stringify(first));
  broker.clock.advance(12 * MINUTE);
  for (const each of [lead, dev, ops]) await each.heartbeat();
  const again = (await claim(lead, "login page")).data;
  check("your own again: a success, unchanged", again.claimed && !again.new && again.task === "Login page" && again.claimed_at === claimed_at && rows().length === 1);
  for (const same of ["login page", "LOGIN_PAGE", "login - page", "login\tpage"]) {
    const refused = await claim(dev, same);
    check(`${JSON.stringify(same)} is the same task: not claimed, and no error`, refused.ok && !refused.data.claimed && !refused.data.new && refused.data.owner_id === lead.id && !refused.data.takeover_allowed, JSON.stringify(refused));
  }
  check("the text", results.claim((await claim(dev, "login page")).data, broker.clock.now()) === `Not claimed: "Login page" belongs to lead/${lead.id} since 12m.`);
  const other = (await claim(dev, "login tests")).data;
  check("a similar name is another task, and the answer lists the open ones", other.new && JSON.stringify(other.others) === JSON.stringify([{ task: "Login page", owner_id: lead.id, owner_name: "lead" }]));
  check("takeover of a free task just claims it", (await claim(ops, "docs", { takeover: true })).data.new === true);
  check("a pool by its ID", (await claim(dev, "by ID", { pool_name: team })).data.claimed && (await unclaim(dev, "by ID", { pool_name: team })).ok);
  check("nobody hears of all this", (await inbox(lead)).length + (await inbox(dev)).length + (await inbox(ops)).length === 0);
}

console.log("--- Refusals");
{
  const guest = await broker.session("guest");
  for (const task of ["", "  ", undefined, 7, "x".repeat(81), "ä".repeat(41)]) check(`the task ${JSON.stringify(task)?.slice(0, 9)}`, (await claim(lead, task)).code === "bad_task" && (await unclaim(lead, task)).code === "bad_task");
  check("80 bytes are allowed", (await claim(lead, ` ${"ä".repeat(40)} `)).data.new && (await unclaim(lead, "Ä".repeat(40))).data.task === "ä".repeat(40));
  check("whoever is not in the pool", (await claim(guest, "x")).code === "not_a_member" && (await unclaim(guest, "x")).code === "not_a_member");
  check("no such pool", (await claim(lead, "x", { pool_name: "nowhere" })).code === "pool_not_found");
  check("the command line owns nothing", (await broker.post("/pool/claim", { peer_id: "cli", pool_name: "team", task: "x" })).code === "peer_not_found");
  check("not without a token", (await broker.post("/pool/claim", { ...lead.auth, pool_name: "team", task: "x" }, { old: true })).status === 401);
  check("takeover must be yes or no", (await claim(dev, "login page", { takeover: "true" })).code === "bad_request");
}

console.log("--- Unclaim and done");
{
  const foreign = await unclaim(dev, "login page"), none = await unclaim(dev, "nothing");
  check("only the owner", foreign.code === "not_owner" && foreign.error === `"Login page" belongs to lead/${lead.id}.`, foreign.error);
  check("what nobody claimed", none.code === "not_claimed" && none.error === '"nothing" is not claimed.', none.error);
  check("free again", JSON.stringify((await unclaim(dev, "Login Tests")).data) === '{"task":"login tests","done":false}' && open() === "Login page,docs" && (await claim(ops, "login tests")).data.new);
  await unclaim(ops, "login tests");
  check("done", JSON.stringify((await unclaim(ops, "docs", { done: true })).data) === '{"task":"docs","done":true}' && open() === "Login page");
  const at = rows().find(({ task }) => task === "docs")!.done_at;
  broker.clock.advance(1_000);
  check("done twice keeps the time", (await unclaim(ops, "docs", { done: true })).ok && rows().find(({ task }) => task === "docs")!.done_at === at);
  broker.clock.advance(2 * 3_600_000);
  for (const each of [lead, dev, ops]) await each.heartbeat();
  const finished = (await claim(dev, "docs")).data;
  check("a finished task is not given out again", !finished.claimed && finished.done_at === at && finished.takeover_allowed && results.claim(finished, broker.clock.now()) === `Not claimed: "docs" was finished by ops/${ops.id} 2h ago. Use takeover=true to do it again.`, JSON.stringify(finished));
  check("not even to the one who did it", !(await claim(ops, "docs")).data.claimed);
  check("it is no open claim of others", (await claim(dev, "more")).data.others.map(({ task }: any) => task).join() === "Login page");
  const redo = (await claim(dev, "docs", { takeover: true })).data;
  check("except by takeover, at once", redo.claimed && redo.new && redo.owner_id === dev.id && redo.done_at === null);
  check("and nobody is told", (await inbox(ops)).length === 0);
  for (const task of ["docs", "more"]) await unclaim(dev, task);
}

console.log("--- Takeover");
{
  check("not from somebody online", !(await claim(dev, "login page", { takeover: true })).data.claimed);
  await lead.unregister();
  await pass(4.5 * MINUTE, dev, ops);
  const early = (await claim(dev, "login page", { takeover: true })).data;
  check("not in the first five minutes offline", !early.claimed && early.owner_state === "offline" && !early.takeover_allowed);
  broker.clock.advance(3 * 3_600_000);   // The computer sleeps.
  for (const each of [dev, ops]) await each.heartbeat();
  check("sleep of the computer does not count", !(await claim(dev, "login page")).data.takeover_allowed);
  await pass(MINUTE, dev, ops);
  const now = (await claim(dev, "login page")).data;
  check("then it is offered", !now.claimed && now.takeover_allowed && / It is offline for 3h; use takeover=true to take it\.$/.test(results.claim(now, broker.clock.now())), results.claim(now, broker.clock.now()));
  const [one, two] = await Promise.all([dev, ops].map((each) => claim(each, "login page", { takeover: true })));
  check("one of two takeovers wins", one.data.new && !two.data.claimed && two.data.owner_id === dev.id && two.data.owner_state === "online", JSON.stringify([one, two]));
  check("the task keeps its name", one.data.task === "Login page" && one.data.claimed_at !== now.claimed_at);
  const [told, ...rest] = await inbox(lead);
  check("the old owner gets a normal message from the new one", !rest.length && told.msg_type === "chat" && told.from_id === dev.id && told.to_you && told.pool_id === team && told.urgency === "now"
    && told.body === `I took over the claim "Login page" because you were offline. Do not continue it without asking me.`, JSON.stringify(told));
  await lead.heartbeat();
  check("which stops it when it returns", (await lead.wait()).unread.total === 1 && !(await claim(lead, "login page")).data.claimed && (await unclaim(lead, "login page")).code === "not_owner");
  await pass(6 * MINUTE, lead, dev, ops);
  check("the new owner gets no notice that its message was not read at once", !(await inbox(dev)).length);
}

console.log("--- The owner goes");
{
  await claim(ops, "one"); await claim(ops, "two"); await claim(ops, "three");
  await unclaim(ops, "three", { done: true });
  await ops.unregister();
  await pass(10 * MINUTE, lead, dev);
  check("offline: it keeps them", open() === "Login page,one,two", open());
  await ops.heartbeat();
  const left = (await ops.post("/pool/leave", { pool_name: "team" })).data;
  check("leave frees the open ones and says which", left.freed_claims.sort().join() === "one,two" && open() === "Login page");
  check("finished ones stay", !(await claim(dev, "three")).data.claimed);
  await ops.post("/pool/join", { pool_name: "team" });
  check("a return does not bring them back", (await claim(dev, "one")).data.new);

  const brief = await broker.session("once:1", { name: "brief" });
  await brief.post("/pool/join", { pool_name: "team" });
  await claim(brief, "short");
  await unclaim(brief, "short", { done: true });
  await claim(brief, "shorter");
  await brief.unregister();
  check("a session that cannot come back frees them at its end", !open().includes("shorter"));
  run("DELETE FROM peers WHERE id = ?", brief.id);
  const orphan = (await claim(dev, "short")).data;
  check("a finished task outlives its owner", !orphan.claimed && orphan.owner_id === brief.id && orphan.owner_name === null && orphan.owner_last_seen === null && orphan.owner_state === "offline" && orphan.takeover_allowed
    && results.claim(orphan, broker.clock.now()).startsWith(`Not claimed: "short" was finished by ${brief.id} `), JSON.stringify(orphan));
  check("and can be done again", (await claim(dev, "short", { takeover: true })).data.new);

  // A broker of 0.2.x after a rollback ends a membership and knows nothing of claims.
  const quitter = await broker.session("quitter");
  await quitter.post("/pool/join", { pool_name: "team" });
  await claim(quitter, "held");
  await claim(quitter, "finished");
  await unclaim(quitter, "finished", { done: true });
  run("UPDATE pool_members SET status = 'left', left_at = ? WHERE peer_id = ?", iso(), quitter.id);
  const before = open();
  restoreAllMemberships();
  check("the next start frees what is still held by somebody who left there, and nothing else", before.includes("held") && open() === before.split(",").filter((task) => task !== "held").join() && rows().some(({ task }) => task === "finished"), `${before} -> ${open()}`);
}

console.log("--- Limits");
{
  const count = rows().length, finished = () => rows().filter(({ done_at }) => done_at).map(({ task }) => task);
  for (const task of finished()) await claim(lead, task, { takeover: true });
  tx(() => { for (let i = count; i < 199; i++) run("INSERT INTO pool_claims (pool_id, task_key, task, owner_id, claimed_at) VALUES (?, ?, ?, ?, ?)", team, `t${i}`, `t${i}`, lead.id, iso()); });
  check("200 claims in a pool", (await claim(dev, "last")).data.new && rows().length === 200);
  check("not one more", (await claim(dev, "too many")).code === "too_many_claims" && (await claim(dev, "too many")).error === "This pool has 200 claims. Unclaim old ones first.");
  check("those that exist still answer", !(await claim(dev, "last")).data.new && !(await claim(dev, "t150")).data.claimed);
  await unclaim(dev, "last");
  check("one less makes room", (await claim(dev, "too many")).data.new);
  // Finished ones make room by themselves, beginning with the one that was finished first. Only their owner could unclaim them.
  for (const task of ["t160", "t150"]) { await unclaim(lead, task, { done: true }); broker.clock.advance(1_000); }
  const next = await claim(dev, "after 200");
  check("a new claim takes the place of the oldest finished one", next.data?.new === true && finished().join() === "t150" && rows().length === 200, JSON.stringify(next));
  check("a refused one takes none", (await claim(ops, "after 200")).data.claimed === false && finished().join() === "t150");
  check("then of the next, and with 200 open ones there is no more room", (await claim(dev, "after 201")).data?.new === true && !finished().length && (await claim(dev, "after 202")).code === "too_many_claims");
  const second = (await dev.post("/pool/create", { name: "second" })).data.pool_id;
  check("each pool has its own", (await claim(dev, "last", { pool_name: "second" })).data.new && get<{ n: number }>("SELECT COUNT(*) AS n FROM pool_claims WHERE pool_id = ?", second)!.n === 1);
}
await broker.close();
finish();
