// The sandbox itself: what happens to an answer, crashes and resumes, and that nothing is left, also when the test is killed.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { alive, sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

if (process.argv[2] === "victim") {   // Is killed below while everything runs.
  const box = await sandbox();
  await box.startBroker();
  const a = await box.agent("a");
  const run = a.run(["/bin/sleep", "60"]);
  await until("the run starts", () => run.pid);
  console.log(JSON.stringify({ root: box.root, pids: [box.brokerPid, a.host.pid, a.serverPid, run.pid] }));
  await sleep(60_000);
}

const box = await sandbox();
await box.startBroker();
const first = box.brokerPid;
await box.startBroker();
check("startBroker() keeps a running broker", box.brokerPid === first);
await box.startBroker({ env: {} });
check("and replaces it if the test asks for a certain one", box.brokerPid !== first && !alive(first) && box.brokerAlive);
const a = await box.agent("a"), b = await box.agent("b"), id = a.id;
const send = async (n: number) => { const { ok, text } = await surface.send(b, a.id, `tok-${n}-end`); if (!ok) throw new Error(text); };

await send(1);
check("swallow: the harness sees the answer that the agent does not", (await surface.check(a, "swallow")).tokens.join() === "1");
await surface.check(a);
await send(2);
check("cancelBefore: gives an answer or none, and the connection stays usable", /^$|tok-2-end/.test((await surface.check(a, "cancelBefore")).text) && a.alive);
await surface.check(a);
await send(3);
check("cancelAfter: the answer was written", (await surface.check(a, "cancelAfter")).tokens.join().endsWith("3"));
await surface.check(a);
await send(4);
check("close: the answer was written, then the server ends", (await surface.check(a, "close")).tokens.join().endsWith("4") && !a.alive);
await a.start();
check("the same session has the same ID after the end of its connection", await a.identify() === id);

await a.stop("SIGKILL");
await box.stopBroker("SIGKILL");
await box.startBroker();
await a.start();
check("after SIGKILL of server and broker too", a.id === id && a.alive);
await a.stop("claude-exit");
await a.killHost();
await a.start();
check("and in a new program after SIGKILL of the old one", a.id === id);
await send(5);
check("messages still arrive", (await surface.check(a)).tokens.includes(5));
for (const env of [{ CCT_DIR: "/tmp/.cct" }, { HOME: process.env.HOME! }, { CCT_BROKER: "http://127.0.0.1:7888" }] as Record<string, string>[]) {
  let refused = "";
  try { box.prepare("x", { env }); } catch (error) { refused = (error as Error).message; }
  check(`refuses ${Object.keys(env)[0]} outside the sandbox`, refused);
}
await box.close();
check("close() removes the folder", !existsSync(box.root));

const lonely = await sandbox();   // Without a broker the session starts one, in a process group of its own.
writeFileSync(join(lonely.dir, "config.json"), '{"strict": false}');   // A server of 0.2.x started before its broker and has no token.
const c = await lonely.agent("c");
const own = readFileSync(join(lonely.root, "pids"), "utf8").split("\n").find((line) => line.endsWith("broker.ts"))?.split(" ")[0];
check("a broker that a session started is known", own && alive(Number(own)));
let left = "";
await lonely.close().catch((error) => { left = error.message; });   // It can end a broker of 0.3.0 properly and must report one of 0.2.x.
check("close() ends it", c.id && !alive(Number(own)), left);
rmSync(lonely.root, { recursive: true, force: true });

const victim = spawn(process.execPath, [...process.execArgv, process.argv[1], "victim"], { stdio: ["ignore", "pipe", "inherit"] });
const { root, pids } = JSON.parse(await new Promise<string>((ok) => victim.stdout.once("data", (data) => ok(String(data))))) as { root: string; pids: number[] };
check("the victim runs", pids.every(alive));
victim.kill("SIGKILL");
await until("all its processes end", () => !pids.some(alive), 15_000);
check("a killed test leaves no process", true);
rmSync(root, { recursive: true, force: true });
finish();
