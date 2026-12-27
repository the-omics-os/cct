// R1 to R4: data of 0.2.10, migrated (once with a crash in the middle), used with every new feature, reopened by 0.2.10, where the
// old sessions send, check, use pools and come back, and then by the new broker again.
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { REPO, same, sql, whoami } from "../compat/helpers.ts";

const OLD = exportRef("v0.2.10");
const box = await sandbox({ broker: OLD, server: OLD });
const columns = () => sql(box.dir, "SELECT (SELECT user_version FROM pragma_user_version) v, COUNT(*) n FROM pragma_table_info('messages')")[0];
const backups = () => { try { return readdirSync(join(box.dir, "backups")); } catch { return []; } };
const sound = (when: string) => check(`${when}: integrity and foreign keys`, sql(box.dir, "PRAGMA integrity_check")[0].integrity_check === "ok" && !sql(box.dir, "PRAGMA foreign_key_check").length, JSON.stringify(sql(box.dir, "PRAGMA foreign_key_check")));

await box.startBroker();
const lead = await box.agent("lead"), dev = await box.agent("dev"), third = await box.agent("third"), leadName = (await whoami(lead)).name, devName = (await whoami(dev)).name;
await surface.create(lead, "team");
for (const agent of [dev, third]) await surface.join(agent, "team");
await surface.send(lead, dev.id, "tok-1-end");
await box.stopBroker();

console.log("--- R3, R4: killed in the migration, then migrated");
const died = await box.startBroker({ repo: REPO, env: { CCT_TEST_CRASH: "migrate" } }).then(() => false, () => true);
check("the broker died inside the migration", died && columns().v === 0);
await box.startBroker({ repo: OLD });
await surface.send(dev, lead.id, "tok-2-end");
check("0.2.10 opens it and works", (await surface.check(lead)).tokens.includes(2));
await box.stopBroker();
await box.startBroker({ repo: REPO });
check("the new broker opens it too", columns().v === 1);
const [first] = backups();

console.log("--- Every new feature");
const neo = await box.agent("neo", { repo: REPO }), extra = await box.agent("extra", { repo: REPO }), away = await box.agent("away", { repo: REPO });
const cct = (action: string, args: object = {}) => neo.tool("cct", { action, ...args });
await cct("create", { pool: "new-team", peer: `${extra.id},${away.id}` });
await cct("join", { pool: "team" });
await cct("claim", { pool: "team", task: "review" });
await cct("claim", { pool: "team", task: "done-already" });
await cct("unclaim", { pool: "team", task: "done-already", done: true });
await cct("remove", { pool: "new-team", peer: extra.id });
await cct("create", { pool: "short" });
await cct("close", { pool: "short" });
await away.stop();
await surface.send(neo, away.id, "tok-3-end");
await surface.send(neo, "@team", "tok-4-end", { urgency: "next" });
await surface.send(neo, lead.id, "tok-5-end", { urgency: "now" });
await surface.send(lead, neo.id, "tok-6-end");
const number = Number(/#(\d+) /.exec((await surface.check(neo)).text)?.[1]);
check("a reply", (await surface.send(neo, "", "tok-7-end", { reply_to: number })).ok);
const used = sql(box.dir, `SELECT (SELECT COUNT(*) FROM pool_claims) claims, (SELECT COUNT(*) FROM pool_claims WHERE done_at IS NOT NULL) done, (SELECT COUNT(*) FROM peer_keys) > 0 keys,
  (SELECT COUNT(*) FROM pool_members WHERE removed_by IS NOT NULL) removed, (SELECT COUNT(*) FROM pools WHERE status = 'archived') closed,
  (SELECT COUNT(*) FROM messages WHERE reply_to IS NOT NULL) replies, (SELECT COUNT(DISTINCT urgency) FROM messages) urgencies`)[0];
same("each one left its rows", JSON.stringify(used), JSON.stringify({ claims: 2, done: 1, keys: 1, removed: 1, closed: 1, replies: 1, urgencies: 2 }));
sound("used");
await neo.stop();
await extra.stop();
await box.stopBroker();

console.log("--- R1: 0.2.10 reopens");
await box.startBroker({ repo: OLD });
same("old sessions keep their IDs and names", `${(await whoami(lead)).name} ${(await whoami(dev)).name}`, `${leadName} ${devName}`);
const got = await surface.check(dev);
check("check: what waits is there", got.tokens.includes(1) && got.tokens.includes(4), got.text);
const sent = await surface.send(dev, lead.id, "tok-8-end");
check("send", sent.ok && (await surface.check(lead)).tokens.includes(8), sent.text);
check("pool create and join", /created/.test(await surface.create(dev, "older")) && !/Failed|Error/.test(await surface.join(lead, "older")));
check("leave", !/Failed|Error/.test(await third.tool("cct_leave_pool", { pool_name: "team" })));
const devId = dev.id;
await dev.stop();
await dev.start();
same("a session that returns is revived with its ID", dev.id, devId);
check("  and its pools", (await dev.tool("cct_list_pools")).includes(devName));
sound("under 0.2.10");
await box.stopBroker();

console.log("--- R2: forward again");
await box.startBroker({ repo: REPO });
check("no second migration and no new backup", columns().v === 1 && backups().join() === [first, ...backups().slice(1)].join() && backups().length === 2, backups().join());
const byOld = sql(box.dir, "SELECT to_id, from_name, reply_to, urgency, client_key FROM messages WHERE body = 'tok-8-end'")[0];
same("rows of the old broker have defaults", JSON.stringify(byOld), JSON.stringify({ to_id: null, from_name: null, reply_to: null, urgency: null, client_key: null }));
await surface.send(lead, dev.id, "tok-9-end");
check("and everything works", (await surface.check(dev)).tokens.includes(9));
await dev.stop();
const back = await box.agent("away", { repo: REPO });
check("what waited for a session that was away is still there", (await surface.check(back)).tokens.includes(3));
sound("forward");

console.log("--- R4: the first backup");
const beside = await sandbox();
cpSync(join(box.dir, "backups", first), join(beside.dir, "cct.db"));
await beside.startBroker({ repo: OLD });
check("opens with 0.2.10", (await beside.post("/health", {}, { method: "GET", old: true })).data.status === "ok" && sql(beside.dir, "SELECT COUNT(*) c FROM pools")[0].c === 1);
await beside.close();
await box.close();
finish();
