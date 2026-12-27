// test: cases v0.2.4; v0.2.10
// A new session with a broker of 0.2.x: everything that broker can do still works, about 2 s later. When it is replaced the session goes on
// without a restart.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { type Claude, claude } from "../harness/claude-hooks.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { type Agent, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

const REF = process.argv[2] ?? "v0.2.10", OLD = exportRef(REF);
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const box = await sandbox({ broker: OLD, server: REPO });
await box.startBroker();
const cct = (a: Agent, action: string, args: object = {}) => a.tool("cct", { action, ...args });
const state = (a: Agent) => { const name = readdirSync(join(box.dir, "sessions")).find((entry) => entry.endsWith(`.${a.serverPid}.state`)); return name ? readFileSync(join(box.dir, "sessions", name), "utf8").trim().split("|") : []; };
const unread = (a: Agent, count: number) => until(`${count} unread`, () => state(a)[4] === String(count), 6_000).then(() => true, () => { console.log(`     ${state(a)}`); return false; });
const nameOf = async (a: Agent) => /^you: [0-9a-f]{8}\/(\S+)/.exec(await cct(a, "status"))![1];

const window: Claude = await claude(box, "one", { env: { CCT_WAIT_TICK: "1", CCT_TEST_SETTLE_MS: "300" } });
const ann = window.agent, bob = await box.agent("bob", { env: { CCT_TEST_SETTLE_MS: "300" } }), old = await box.agent("old", { repo: OLD });
const annName = await nameOf(ann), bobName = await nameOf(bob);

console.log("--- Messages");
{
  const notice = "CCT: the broker (0.2.x) is older than this session";
  await until("the session polls", async () => (await cct(ann, "status")).includes("\ndelivery: polling every 2 s, "), 6_000);
  const text = await cct(ann, "status");
  check("status names the reason and the remedy", text.includes(`delivery: polling every 2 s, ${notice}`) && text.includes("Run: cct restart; messages arrive by polling"), text);
  check("a session of 0.2.x and one of 0.3.0 find each other", (await old.tool("cct_list_peers")).includes(ann.id) && (await cct(ann, "peers")).includes(old.id));
  await old.tool("cct_send_message", { to: ann.id, message: "tok-1-end" });
  check("the state file shows it", await unread(ann, 1));
  check("the hook announces it", (await window.tool("Bash")).refused?.startsWith("CCT: 1 unread message(s) (DM:1)."));
  same("the check returns it", (await surface.check(ann)).tokens.join(), "1");
  check("  and the file is empty", await unread(ann, 0));
  await sleep(2_500);
  same("read after the settling time", (await box.post("/message/unread-count", { peer_id: ann.id }, { old: true })).data.total, 0);

  const sent = await surface.send(ann, bobName, "tok-2-end", { urgency: "next", reply_to: 1 });
  same("send by name", sent.text, `Sent #${/#(\d+)/.exec(sent.text)?.[1]} to ${bobName}/${bob.id}. The broker is older: reply_to and urgency were ignored.`);
  same("  it arrives", (await surface.check(bob)).tokens.join(), "2");
  check("  an answer needs a receiver", (await surface.send(ann, "", "x", { reply_to: 2 })).text.includes(`has no single sender to answer. Pass "to".`));
  check("  no similar name", /no peer has the name or ID/.test((await surface.send(ann, bobName.slice(0, -1), "x")).text));
  check("  not to itself", /yourself/.test((await surface.send(ann, annName, "x")).text));
  await surface.send(ann, `${bobName}/${bob.id}`, "tok-3-end");
  same("a check whose answer is lost brings the message again", `${(await surface.check(bob, "cancelAfter")).tokens} ${(await until("again", async () => { const got = await surface.check(bob); return got.tokens.length ? got : undefined; })).markedRepeat}`, "3 3");
}

console.log("--- Pools");
{
  check("create with a peer", /^Created @team\.\nAdded to @team: /.test(await cct(ann, "create", { pool: "team", purpose: "test", peer: bobName })));
  check("  a taken name", /already exists/.test(await cct(bob, "create", { pool: "team" })));
  const joined = await old.tool("cct_join_pool", { pool_name: "team" });
  check("a session of 0.2.x joins", /[Jj]oined/.test(joined), joined);
  const invited = await surface.check(bob);
  check("the invitation arrives", invited.text.includes("added to pool team"), invited.text);
  check("pools names the members", (await cct(ann, "pools", { pool: "team" })).includes("Members (3): "));
  same("the list does not invent a last message", (await cct(ann, "pools")).split("\n")[0], `@team: 3 members, 3 online. "test"`);
  check("join tells what there is to know", /^You are already a member\.\n@team\. Purpose: "test"/.test(await cct(bob, "join", { pool: "team" })));
  await surface.check(ann);
  const all = await surface.send(ann, "@team", "tok-4-end"), one = await surface.send(ann, `@team/${bobName}`, "tok-5-end");
  check("send to all and to one", all.ok && one.ok && all.text.includes("2 members"), `${all.text}\n${one.text}`);
  same("  both arrive, in the order of sending", (await surface.check(bob)).tokens.join(), "4,5");
  check("  the session of 0.2.x gets the first only", (await old.tool("cct_check_messages")).includes("tok-4-end"));
  for (const [action, args] of [["claim", { task: "t" }], ["unclaim", { task: "t" }], ["history", {}], ["close", {}], ["remove", { peer: bob.id }]] as const) {
    same(`${action} says what it needs`, await cct(ann, action, { pool: "team", ...args }), "Needs broker 0.3.0. Run: cct restart");
  }
  same("leave", await cct(bob, "leave", { pool: "team" }), "Left @team.");
  check("  no longer a member", /not a member/.test((await surface.send(bob, "@team", "x")).text));
}

console.log("--- Presence, /clear and the new broker");
{
  await window.prompt("work");
  await window.stop();
  await sleep(1_000);
  await window.sessionStart("clear");
  const second = window.session;
  await until("the hook noted it", () => readFileSync(join(box.dir, "sessions", `${ann.host.pid}.session`), "utf8").startsWith(second));
  await sleep(6_000);
  same("/clear: the identity stays", await ann.identify(), ann.id);
  await surface.send(bob, ann.id, "tok-6-end");
  await until("a message starts a turn", () => window.wakes.length === 1, 8_000);
  await window.settled();
  check("a message starts an idle session here too", true);

  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  await until("push", async () => (await cct(ann, "status")).includes("\ndelivery: push\n"), 40_000);
  check("the new broker: push, without a restart of the session", true);
  same("  the same identity and pools", `${await ann.identify()} ${(await cct(ann, "status")).includes("@team")}`, `${ann.id} true`);
  await until("the session polls no longer", () => surface.send(bob, ann.id, "tok-7-end").then(({ ok }) => ok));
  check("  a message is there at once", await until("announced", () => Number(state(ann)[4]) > 0, 1_500).then(() => true, () => false));
  await ann.stop();
  window.agent.env.CLAUDE_CODE_SESSION_ID = second;
  await window.agent.host.quit();
  await window.resume(second);
  same("  the session ID of /clear leads to the identity, also in a new process", await ann.identify(), ann.id);
  check("  nothing of the old times is left", !existsSync(join(box.dir, "sessions", `${second}.state`)));
}
await box.close();

console.log("--- With a token");
{
  const lan = await sandbox({ broker: OLD, server: REPO }), env = { CCT_TOKEN: "secret-token" };
  await lan.startBroker({ env });
  const a = await lan.agent("a", { env }), b = await lan.agent("b", { env }), c = await lan.agent("c", { env: { CCT_TOKEN: "wrong" }, identify: false });
  await surface.send(a, b.id, "tok-1-end");
  same("messages", (await surface.check(b)).tokens.join(), "1");
  same("a wrong one: the agent hears what is missing", await cct(c, "status"), "unauthorized — set CCT_TOKEN");
  await lan.close();
}
finish();
