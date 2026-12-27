// test: cases v0.2.4; v0.2.10
// /clear in a new session while an old broker runs, then `cct restart`: the new conversation ID becomes a second key of the same
// identity, so that both conversations lead back to it after the program was closed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO, same, sql } from "./helpers.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10");
const box = await sandbox({ broker: OLD, server: REPO });
await box.startBroker();
const window = await claude(box, "first-conversation", { env: { CCT_WAIT_TICK: "1", CCT_TEST_SETTLE_MS: "300" } });
const ann = window.agent, bob = await box.agent("bob", { repo: OLD }), id = ann.id;
await surface.create(bob, "team");
await surface.join(ann, "team");
await window.prompt("work");
await window.stop();
await window.sessionStart("clear");
const second = window.session;
await until("the hook noted it", () => readFileSync(join(box.dir, "sessions", `${ann.host.pid}.session`), "utf8").startsWith(second));
await sleep(3_000);
same("/clear under the old broker: the identity stays", await ann.identify(), id);
check("  and its pools", (await ann.tool("cct", { action: "status" })).includes("@team"));
await surface.send(bob, id, "tok-1-end");

check("cct restart", (await cct(box, REPO, ["restart"])).code === 0);
await until("push", async () => (await ann.tool("cct", { action: "status" })).includes("\ndelivery: push\n"), 40_000);
await until("the key arrived", () => sql(box.dir, "SELECT 1 FROM peer_keys WHERE session_key = ? AND peer_id = ?", second, id).length === 1, 8_000)
  .then(() => check("the new conversation ID is a key of the identity", true), () => check("the new conversation ID is a key of the identity", false, JSON.stringify(sql(box.dir, "SELECT * FROM peer_keys"))));
same("one identity, not two", sql(box.dir, "SELECT COUNT(*) c FROM peers WHERE session_key IN (?, ?)", "first-conversation", second)[0].c, 1);

for (const conversation of [second, "first-conversation"]) {
  await ann.stop();
  window.agent.env.CLAUDE_CODE_SESSION_ID = conversation;
  await window.agent.host.quit();
  await window.resume(conversation);
  same(`closed and resumed as ${conversation === second ? "the conversation of /clear" : "the first conversation"}: the same ID`, await ann.identify(), id);
  check("  in its pool", (await ann.tool("cct", { action: "status" })).includes("@team"));
}
await box.close();
finish();
