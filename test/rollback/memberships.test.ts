// test: cases sweep; keys; claims; removed
// What one sweep of 0.2.10 does with sessions that the new broker stored as offline; an identity with two
// keys over a rollback; tasks of those who left a pool under 0.2.10; a removed member that is invited there again.
import { check, finish } from "../harness/check.ts";
import { clockBroker } from "../harness/clock.ts";
import { pidStart } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";
import { newSession, oldSession, REPO, same, sql } from "../compat/helpers.ts";

const WHAT = process.argv[2] ?? "sweep", OLD = exportRef("v0.2.10");
const box = await sandbox();
const members = () => sql(box.dir, "SELECT pool_id, peer_id FROM pool_members WHERE status = 'active' ORDER BY 1, 2").map((row) => `${row.pool_id} ${row.peer_id}`);
const unread = () => sql(box.dir, "SELECT message_id, peer_id FROM message_recipients WHERE read_at IS NULL ORDER BY 1, 2").map((row) => `${row.message_id} ${row.peer_id}`);
const pools = () => sql(box.dir, "SELECT id, status FROM pools ORDER BY 1").map((row) => `${row.id} ${row.status}`);
await box.startBroker({ repo: OLD });
await oldSession(box, "upgraded");
await box.stopBroker();
await box.startBroker({ repo: REPO });

if (WHAT === "sweep") {
  const writer = await newSession(box, "writer", { pid_start: pidStart() });   // Online: its process has to pass the old sweep.
  const offline = [];
  for (let p = 0; p < 8; p++) {
    await writer.post("/pool/create", { name: `pool-${p}` });
    for (let i = 0; i < 5; i++) {
      const member = await newSession(box, `member-${p}-${i}`);
      await member.post("/pool/join", { pool_name: `pool-${p}` });
      offline.push(member);
    }
  }
  for (const member of offline) await member.close();
  for (let p = 0; p < 8; p++) await writer.post("/message/send", { to: `@pool-${p}`, body: "for all", urgency: "next" });
  await box.stopBroker();
  const before = { members: members(), unread: unread(), pools: pools(), messages: sql(box.dir, "SELECT COUNT(*) c FROM messages")[0].c };
  same("40 offline members in 8 pools with unread broadcasts", `${offline.length} ${before.members.length} ${before.unread.length >= 40}`, "40 48 true");
  const old = await clockBroker({ repo: OLD, dir: box.dir });
  old.housekeep();
  old.clock.advance(31_000);
  old.housekeep();
  await old.close();
  same("memberships after a sweep of 0.2.10", members().join(), before.members.join());
  same("unread counts", unread().join(), before.unread.join());
  same("pools", pools().join(), before.pools.join());
  same("no notice about a broadcast", sql(box.dir, "SELECT COUNT(*) c FROM messages")[0].c, before.messages);
}

if (WHAT === "keys") {
  const a = await newSession(box, "key-one"), b = await newSession(box, "other");
  await a.post("/peer/rekey", { session_key: "key-two" });
  await a.post("/pool/create", { name: "team" });
  await a.close();
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
  const newest = await oldSession(box, "key-two");
  same("0.2.10: the newest key gives the same ID", newest.id, a.id);
  const earlier = await oldSession(box, "key-one");
  check("  an earlier one a new ID", earlier.id !== a.id, earlier.id);
  await earlier.post("/pool/join", { pool_name: "team" });
  await earlier.close();
  await newest.close();
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  same("forward: the earlier key leads to the first identity again", (await newSession(box, "key-one")).id, a.id);
  same("  and so does the newest", (await newSession(box, "key-two")).id, a.id);
  same("  the row that was made meanwhile stays separate", sql(box.dir, "SELECT COUNT(*) c FROM peers WHERE id = ?", earlier.id)[0].c, 1);
  check("  and it can be invited again", !!b.id && (await (await newSession(box, "key-one")).post("/pool/invite", { pool_name: "team", peers: [earlier.id] })).ok);
}

if (WHAT === "claims") {
  const names = ["leaves", "closes", "stays"];
  const fresh = await Promise.all(names.map((name) => newSession(box, name)));
  await fresh[2].post("/pool/create", { name: "team" });
  for (const session of fresh.slice(0, 2)) await session.post("/pool/join", { pool_name: "team" });
  const claim = (session: (typeof fresh)[number], task: string, takeover = false) => session.post("/pool/claim", { pool_name: "team", task, takeover });
  await claim(fresh[0], "task-of-who-leaves");
  await claim(fresh[0], "finished");
  await fresh[0].post("/pool/unclaim", { pool_name: "team", task: "finished", done: true });
  await claim(fresh[1], "task-of-who-closes");
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
  const leaver = await oldSession(box, "leaves"), closer = await oldSession(box, "closes");
  await leaver.post("/pool/leave", { pool_name: "team" });
  await closer.close();
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  const stays = await newSession(box, "stays");
  const freed = (await claim(stays, "task-of-who-leaves")).data;
  same("the task of an owner that left under 0.2.10 is free", `${freed.claimed} ${freed.new}`, "true true");
  const kept = (await claim(stays, "task-of-who-closes", true)).data;
  same("that of one that only closed its session stays with it", `${kept.claimed} ${kept.owner_id}`, `false ${fresh[1].id}`);
  same("a finished task stays finished", (await claim(stays, "finished")).data.claimed, false);
}

if (WHAT === "removed") {
  const lead = await newSession(box, "lead"), invited = await newSession(box, "invited"), out = await newSession(box, "out");
  await lead.post("/pool/create", { name: "team" });
  await lead.post("/pool/invite", { pool_name: "team", peers: ["invited", "out"] });
  for (const peer of [invited, out]) {
    await lead.post("/pool/remove", { pool_name: "team", peer: peer.key });
    await peer.close();
  }
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
  const oldLead = await oldSession(box, "lead"), again = await oldSession(box, "invited"), still = await oldSession(box, "out");
  check("0.2.10 invites one of two removed members again", (await oldLead.post("/pool/invite", { pool_name: "team", target_peer_id: again.id })).ok);
  await again.close();
  await still.close();
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  await newSession(box, "invited");
  await newSession(box, "out");
  same("that one is a member, the other is not", members().map((row) => row.split(" ")[1]).sort().join(), [lead.id, invited.id].sort().join());
  same("  and may join, the other may not", `${(await invited.post("/pool/join", { pool_name: "team" })).data?.already} ${(await out.post("/pool/join", { pool_name: "team" })).code}`, "true removed");
}
await box.close();
finish();
