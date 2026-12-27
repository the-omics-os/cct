// A simulated os session with the real extension and the real server: what the model reads, and what starts it. Also an extension of 0.2.10
// with the new server, and the new one with a server or a broker of 0.2.10, because the parts are not replaced at the same moment.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { type Os, os } from "../harness/os-host.ts";
import { type Agent, sandbox, type Sandbox } from "../harness/sandbox.ts";
import { surface, tokens } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

let n = 0;
async function send(from: Agent, to: string, o: object = {}): Promise<number> {
  const { ok, text } = await surface.send(from, to, `tok-${++n}-end`, o);
  if (!ok) throw new Error(text);
  return n;
}
/** The body is in the feed. The footer counts a message a few ms earlier. */
const offered = (box: Sandbox, a: Os, sent: number) => until("the body is in the feed", () => readFileSync(join(box.dir, "flags", `${a.agent.id}.os-inbox`), "utf8").includes(`tok-${sent}-end`));
const read = (box: Sandbox, a: Os) => until("everything counts as read", async () => (await box.post("/message/unread-count", { peer_id: a.agent.id })).data?.total === 0);
/** Every request begins with the complete text of the one before it, or the prompt cache of the session is lost. */
const onlyAppends = ({ requests }: Os) => requests.every(({ text }, i) => !i || text.startsWith(requests[i - 1].text));
const last = (a: Os) => a.requests.at(-1)!;

{
  const box = await sandbox();
  await box.startBroker();
  const sender = await box.agent("sender"), a = await os(box, "session-1"), { id } = a.agent;
  await surface.create(sender, "billing");
  await surface.join(a.agent, "billing");

  let sent = await send(sender, "@billing", { urgency: "next" });
  await until("the footer counts it", () => a.footer.includes("@billing(1)"));
  await sleep(1_500);
  check("`next` does not start an idle session", a.requests.length === 0, a.footer);
  const now = await send(sender, `@billing/${id}`);
  await until("a run", () => a.settledRuns === 1);
  check("a directed pool message does, and the run reads both", a.requests.length === 1 && tokens(last(a).text).join() === `${sent},${now}` && last(a).trigger === "extension", last(a).text);
  check("each has the line of its pool", last(a).text.includes('Pool "billing", to all members.\nSender') && last(a).text.includes('Pool "billing", to you.\nSender'), last(a).text);
  await read(box, a);
  check("both count as read", true);
  sent = await send(sender, "@billing");
  await until("a run", () => a.settledRuns === 2);
  check("a broadcast with `now` starts one too", tokens(last(a).text).at(-1) === sent);
  await read(box, a);

  a.model({ stopReason: "toolUse", hold: true });
  a.prompt("work");
  await until("the run of the user", () => a.requests.length === 3);
  sent = await send(sender, "@billing", { urgency: "next" });
  await offered(box, a, sent);
  a.release();
  await until("the run ends", () => a.settledRuns === 3);
  check("busy: `next` too is there after the tool, without a run of its own", a.requests.length === 4 && last(a).trigger === "user" && tokens(last(a).text).at(-1) === sent, `${sent}: ${a.footer} ${a.requests.map(({ trigger, text }) => trigger + tokens(text)).join(" ; ")}`);
  await read(box, a);

  a.model({ stopReason: "stop", hold: true });
  a.prompt("work");
  await until("the run of the user", () => a.requests.length === 5);
  sent = await send(sender, "@billing", { urgency: "next" });
  await offered(box, a, sent);
  a.release();
  await until("the run ends", () => a.settledRuns === 4);
  await sleep(1_500);
  check("`next` does not extend a run that ends", a.requests.length === 5);
  const { text } = await surface.check(a.agent);
  check("a check hands it over instead", tokens(text).join() === `${sent}`, text);
  a.prompt("go on");
  await until("the next run", () => a.settledRuns === 5);
  check("then the feed does not repeat it", !tokens(last(a).text).includes(sent), last(a).text);

  a.model({ stopReason: "stop", hold: true });
  a.prompt("work");
  await until("the run of the user", () => a.requests.length === 7);
  a.esc();
  await until("the run is over", () => a.settledRuns === 6);
  a.model({ stopReason: "stop" });
  sent = await send(sender, id);
  await until("the footer counts it", () => a.footer.includes("DM(1)"));
  await sleep(1_500);
  check("nothing starts after Esc", a.requests.length === 7 && a.footer.includes("paused"), a.footer);
  a.command("cct-wake", "resume");
  await until("a run", () => a.settledRuns === 7);
  check("/cct-wake resume lets it start", tokens(last(a).text).at(-1) === sent);
  await read(box, a);

  for (let i = 0; i < 25; i++) await send(sender, "@billing", { urgency: "next" });
  await until("the footer counts them", () => a.footer.includes("@billing(25)"));
  await sleep(1_500);
  check("many messages with `next` start nothing", a.settledRuns === 7);
  sent = await send(sender, `@billing/${id}`);
  await until("a run reads the last message", () => tokens(last(a).text).includes(sent));
  check("a message that starts a run is not held back by more of them than one feed holds", tokens(last(a).text).slice(-26).join() === Array.from({ length: 26 }, (_, i) => sent - 25 + i).join(), last(a).text);
  await read(box, a);
  check("every request only appends to the one before", onlyAppends(a), a.requests.map(({ text }) => text).join("\n=====\n"));
  const all = tokens(last(a).text);
  check("no message stands there twice", new Set(all).size === all.length, all.join());
  await box.close();
}
{
  const box = await sandbox(), old = exportRef("v0.2.10");
  await box.startBroker();
  const sender = await box.agent("sender"), a = await os(box, "session-1", { extension: join(old, "os-extension.ts") });
  await surface.create(sender, "billing");
  await surface.join(a.agent, "billing");
  await send(sender, "@billing");
  await until("the footer counts it", () => a.footer.includes("@billing(1)"));
  const sent = await send(sender, a.agent.id);
  await until("a run", () => a.settledRuns === 1);
  check("extension of 0.2.10: a pool message in the feed does not stop direct ones", tokens(last(a).text).join() === `${sent}`, last(a).text);
  check("it names the pool message as before", last(a).text.includes("1 pool message(s) are available through cct_check_messages."), last(a).text);
  await until("the receipt", async () => (await box.post("/message/unread-count", { peer_id: a.agent.id })).data?.total === 1);
  check("its receipt counts", !a.footer.includes("inbox stale"), a.footer);
  await box.close();
}
{
  const old = exportRef("v0.2.10"), box = await sandbox();
  writeFileSync(join(box.dir, "config.json"), '{"strict": false}');   // A server of 0.2.x sends no token.
  await box.startBroker();
  const sender = await box.agent("sender"), a = await os(box, "session-1", { repo: old, extension: join(REPO, "os-extension.ts") });
  const sent = await send(sender, a.agent.id);
  await until("a run", () => a.settledRuns === 1);
  check("server of 0.2.10 with the new extension: a direct message starts a run", tokens(last(a).text).join() === `${sent}`, last(a).text);
  await read(box, a);
  check("and is received", true);
  await box.close();
}
{
  const box = await sandbox({ broker: exportRef("v0.2.10") });
  await box.startBroker();
  const sender = await box.agent("sender"), a = await os(box, "session-1", { repo: REPO });
  await surface.create(sender, "billing");
  await surface.join(a.agent, "billing");
  const quiet = await send(sender, "@billing");
  await until("the footer counts it", () => a.footer.includes("@billing(1)"));
  await sleep(1_500);
  check("broker of 0.2.10: a pool message has no urgency and starts nothing", a.requests.length === 0, a.footer);
  const sent = await send(sender, a.agent.id);
  await until("a run", () => a.settledRuns === 1);
  check("a direct message starts a run, which reads both", tokens(last(a).text).join() === `${quiet},${sent}`, last(a).text);
  await read(box, a);
  await sleep(2_500);   // The server asks this broker every 2 s.
  check("and nothing comes twice", a.requests.length === 1, a.footer);
  await box.close();
}
finish();
