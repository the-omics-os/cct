// The os feed with the real broker and the real server. This test plays the extension: it reads the feed and writes receipts.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxMessage } from "../../shared/types.ts";
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { type Agent, sandbox, type Sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

const box = await sandbox();
await box.startBroker();
const sender = await box.agent("sender");
const pool = async (a: Agent) => { await surface.create(sender, "billing"); await surface.join(a, "billing"); };

class Files {
  private readonly dir: string;
  constructor(readonly a: Agent, box: Sandbox) { this.dir = box.dir; }
  path(kind: string): string { return join(this.dir, "flags", `${this.a.id}.os-${kind}`); }
  json(kind: string): any { try { return JSON.parse(readFileSync(this.path(kind), "utf8")); } catch { return undefined; } }
  /** The bodies in the feed, direct ones and those of pools. */
  get bodies(): string[][] { const feed = this.json("inbox"); return feed ? [feed.messages, feed.poolMessages].map((list: InboxMessage[]) => list.map(({ body }) => body)) : []; }
  has(...bodies: string[]): boolean { return bodies.join() === this.bodies.flat().join(); }
  ids(): number[] { return this.json("inbox").messages.concat(this.json("inbox").poolMessages).map(({ message_id }: InboxMessage) => message_id); }
  receipt(consumed: number[], over: object = {}): void {
    const { peerId, sessionId, producer } = this.json("inbox"), path = this.path("receipt");
    writeFileSync(`${path}.test`, JSON.stringify({ version: 1, peerId, sessionId, producer, consumed, ...over }), { mode: 0o600 });
    renameSync(`${path}.test`, path);
  }
}
const unread = async (b: Sandbox, id: string): Promise<number> => (await b.post("/message/unread-count", { peer_id: id })).data?.total;

{
  const a = await box.agent("os-1", { runtime: "os", env: { CCT_TEST_SETTLE_MS: "100" } }), files = new Files(a, box);
  await pool(a);
  await surface.send(sender, a.id, "one 🦞");
  await surface.send(sender, "@billing", "two");
  const began = performance.now();
  await until("the bodies", () => files.has("one 🦞", "two"));
  check("a message is in the feed at once, without polling", performance.now() - began < 1_000);
  const feed = files.json("inbox");
  check("direct and pool messages in their fields", files.bodies[0].length === 1 && files.bodies[1].length === 1 && feed.poolMessages[0].pool_name === "billing" && feed.poolMessages[0].to_you === false, JSON.stringify(feed));
  check("the feed names session, peer and the owner in the pidmap", feed.sessionId === "os-1" && feed.peerId === a.id && readFileSync(join(box.dir, "pidmaps/os_os-1"), "utf8").split("|")[2] === feed.producer && feed.localBroker === true);
  check("only the user can read it", (statSync(files.path("inbox")).mode & 0o777) === 0o600 && (statSync(join(box.dir, "flags")).mode & 0o777) === 0o700);
  check("being offered is not being read", await unread(box, a.id) === 2);

  const [first, second] = files.ids();
  files.receipt([first, 999_999]);
  await until("the server has looked at the bad receipt", async () => { await new Promise((ok) => setTimeout(ok, 1_200)); return true; });
  check("a receipt with an unknown ID counts for nothing and stays", await unread(box, a.id) === 2 && existsSync(files.path("receipt")));
  files.receipt([first]);
  await until("the receipt", async () => await unread(box, a.id) === 1);
  await until("the receipt goes", () => !existsSync(files.path("receipt")));
  check("a receipt marks exactly its message as read", files.has("two"));

  await box.stopBroker();
  files.receipt([second]);
  await box.startBroker();
  await until("the receipt after the restart", async () => await unread(box, a.id) === 0, 12_000);
  check("a receipt that found no broker is sent again", true);

  await surface.send(sender, a.id, "three");
  await until("the next body", () => files.has("three"));
  const { text } = await surface.check(a);
  check("a check returns it, and its body has left the feed before the answer", text.includes("> three") && files.has(), text);
  check("the generation tells the extension that the agent has read", files.json("notify").readGeneration === 1 && files.json("notify").count === 0);
  await until("the answer counts as read", async () => await unread(box, a.id) === 0);

  await surface.send(sender, a.id, "four");
  await surface.send(sender, a.id, "five");
  await until("two bodies", () => files.has("four", "five"));
  files.receipt([files.ids()[0]]);
  await a.stop();
  check("a receipt from the last moment counts, what was only offered stays unread", await unread(box, a.id) === 1);
  check("the end removes the feed", !existsSync(files.path("inbox")) && !existsSync(files.path("notify")));
  await a.start();
  await until("the rest", () => files.has("five"));
  check("the next server of the session offers what is left", true);
  await a.host.quit();
}
{
  const a = await box.agent("os-2", { runtime: "os", env: { CCT_OS_INBOX_BODY: "0" } }), files = new Files(a, box);
  await surface.send(sender, a.id, "secret");
  await until("the counts", () => files.json("notify")?.count === 1);
  check("without CCT_OS_INBOX_BODY no body is written", !existsSync(files.path("inbox")));
  await a.host.quit();
}
await box.close();
{
  const old = await sandbox({ broker: exportRef("v0.2.10") });
  await old.startBroker();
  const from = await old.agent("sender"), a = await old.agent("os-1", { runtime: "os", repo: join(import.meta.dirname, "../..") }), files = new Files(a, old);
  await surface.send(from, a.id, "from an old broker");
  await until("the body", () => files.has("from an old broker"));
  files.receipt(files.ids());
  await until("the receipt", async () => await unread(old, a.id) === 0);
  check("a broker of 0.2.10: feed and receipt work at polling speed", true);
  await old.close();
}
finish();
