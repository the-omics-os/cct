// R5: rows that the clean-up, a removal and the end of a pool take away, then 0.2.10 on what is left. The clock of the new broker is
// 40 days ahead of the data, so that everything is old enough.
import { check, finish } from "../harness/check.ts";
import { clockBroker } from "../harness/clock.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";
import { newSession, oldSession, REPO, sql } from "../compat/helpers.ts";

const OLD = exportRef("v0.2.10"), DAY = 86_400_000;
const box = await sandbox();
await box.startBroker({ repo: OLD });
await oldSession(box, "upgraded");
await box.stopBroker();
await box.startBroker({ repo: REPO });
const lead = await newSession(box, "lead"), dev = await newSession(box, "dev"), gone = await newSession(box, "gone");
for (const name of ["team", "ended"]) await lead.post("/pool/create", { name });
for (const session of [dev, gone]) await session.post("/pool/join", { pool_name: "team" });
await dev.post("/pool/join", { pool_name: "ended" });
await dev.post("/peer/rekey", { session_key: "dev-second" });
await gone.post("/pool/claim", { pool_name: "team", task: "left-behind" });
await dev.post("/pool/claim", { pool_name: "ended", task: "in-an-ended-pool" });
const read = async (to: typeof dev, body: object) => {
  const { data } = await lead.post("/message/send", body);
  await to.post("/message/read", { message_ids: [data.message_id] });
};
await read(dev, { to: dev.id, body: "old and read" });
await read(dev, { to: "@ended", body: "old, read, in a pool", urgency: "next" });
await lead.post("/pool/close", { pool_name: "ended" });
await lead.post("/pool/remove", { pool_name: "team", peer: dev.id });
await lead.post("/message/send", { to: gone.id, body: "never read" });
await gone.close();
await box.stopBroker();

const count = (table: string) => sql(box.dir, `SELECT COUNT(*) c FROM ${table}`)[0].c as number;
const tables = ["messages", "message_recipients", "peers", "pools", "pool_members", "peer_keys", "pool_claims"];
const before = Object.fromEntries(tables.map((table) => [table, count(table)]));
const later = await clockBroker({ dir: box.dir, start: Date.now() + 40 * DAY });
await later.clean();
// Hour by hour, past the week after a long absence in which no identity goes, and past every lease.
for (let i = 0; i < 9 * 24; i++) { later.clock.advance(3_600_000); later.housekeep(); }
await later.clean();
await later.close();
const after = Object.fromEntries(tables.map((table) => [table, count(table)]));
check("messages, identities, pools and claims were deleted", ["messages", "peers", "pools", "pool_claims", "peer_keys"].every((table) => after[table] < before[table]), `${JSON.stringify(before)} ${JSON.stringify(after)}`);

await box.startBroker({ repo: OLD });
check("0.2.10 opens what is left", sql(box.dir, "PRAGMA integrity_check")[0].integrity_check === "ok" && !sql(box.dir, "PRAGMA foreign_key_check").length, JSON.stringify(sql(box.dir, "PRAGMA foreign_key_check")));
const a = await oldSession(box, "after-a"), b = await oldSession(box, "after-b");
const made = await a.post("/pool/create", { name: "ended" });
check("it can make a pool with the name of an ended one", made.ok, JSON.stringify(made));
await b.post("/pool/join", { pool_name: "ended" });
const sent = await a.post("/message/send", { to_peer_id: b.id, body: "hello" });
const got = await b.post("/message/peek");
check("send and read work", sent.ok && JSON.stringify(got.data).includes("hello"), `${JSON.stringify(sent)} ${JSON.stringify(got)}`);
await a.close();
await b.close();
check("so does leaving, without a foreign key error", !sql(box.dir, "PRAGMA foreign_key_check").length);
await box.close();
finish();
