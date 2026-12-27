// Two servers of one os session, as after a reload of the adapter: one of them owns the feed, and the other one never disturbs it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { type Agent, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const box = await sandbox();
await box.startBroker();
const sender = await box.agent("sender");
const one = await box.agent("session", { runtime: "os" }), two = await box.agent("session", { runtime: "os", host: one });
const feed = (): any => { try { return JSON.parse(readFileSync(join(box.dir, "flags", `${one.id}.os-inbox`), "utf8")); } catch { return undefined; } };
const owner = () => Number(readFileSync(join(box.dir, "pidmaps/os_session"), "utf8").split("|")[2].split("-")[0]);
const bodies = () => feed()?.messages.map(({ body }: { body: string }) => body).join();
const offered = (text: string) => until(`the feed holds "${text}"`, () => bodies() === text && Number(feed().producer.split("-")[0]) === owner(), 12_000);
/** This server knows of so many unread messages. */
const knows = (a: Agent, count: number) => until("the server has heard of the message", () => Number(readFileSync(join(box.dir, "sessions", `${a.host.pid}.${a.serverPid}.state`), "utf8").split("|")[4]) === count);

check("both are the same peer, and the newest server owns the feed", one.id === two.id && owner() === two.serverPid);
await surface.send(sender, one.id, "one");
await offered("one");
await knows(one, 1);
check("the other server leaves the feed alone", owner() === two.serverPid);

await box.stopBroker("SIGKILL");
const failed = await one.toolResult("cct_check_messages");   // It may find the broker that a server has started again.
await box.startBroker();
if (failed.isError) check("a check without an answer moves nothing", owner() === two.serverPid);
const { text } = failed.isError ? await surface.check(one) : failed;
check("a check in the other server returns the message and takes the feed", text.includes("> one") && owner() === one.serverPid, text);
await until("the feed is empty", () => bodies() === "");
check("the generation has gone up", JSON.parse(readFileSync(join(box.dir, "flags", `${one.id}.os-notify`), "utf8")).readGeneration >= 1);
await sleep(5_500);   // Both have looked again, and the answer counts as read.
check("what was returned does not come back", bodies() === "" && owner() === one.serverPid);

process.kill(one.serverPid, "SIGSTOP");
try {
  await surface.send(sender, one.id, "two");
  await knows(two, 1);
  await sleep(300);
  check("an owner that hangs is not replaced", owner() === one.serverPid && bodies() === "");
} finally { process.kill(one.serverPid, "SIGCONT"); }
await offered("two");
check("it goes on when it runs again", owner() === one.serverPid);

await one.stop("SIGKILL");
await surface.send(sender, two.id, "three");
await offered("two,three");
check("an owner that died is replaced, with everything that is unread", owner() === two.serverPid);
await two.stop();
check("the last server takes its files away", !existsSync(join(box.dir, "flags", `${one.id}.os-inbox`)));
await box.close();
finish();
