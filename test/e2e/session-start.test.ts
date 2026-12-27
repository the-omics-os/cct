// test: fast
// Start and end of a real session server: without a broker, with a damaged configuration, and each way in which a program ends it.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const timed = async (work: Promise<unknown>) => { const began = performance.now(); await work; return performance.now() - began; };

console.log("--- Without a broker");
{
  const box = await sandbox(), config = join(box.dir, "config.json");
  const state = () => { const name = readdirSync(join(box.dir, "sessions")).find((entry) => entry.endsWith(".state")); return name ? readFileSync(join(box.dir, "sessions", name), "utf8") : ""; };
  // An address that leads to another machine, through a tunnel. The local token file does not count then.
  writeFileSync(join(box.dir, "token"), `${"b".repeat(64)}\n`);
  writeFileSync(config, JSON.stringify({ remote: true, token: "b".repeat(64) }));
  const a = box.prepare("a", { identify: false });
  const ms = await timed(a.start());
  check("initialize and tools/list answer at once", ms < 5_000 && a.tools.length === 3, `${ms}`);
  check("the state file is there before the registration", state().startsWith("1|claude|-|0|0|0|"), state());
  await sleep(1_500);
  check("no broker was started for a remote one", !box.brokerAlive);
  const began = performance.now();
  await box.startBroker();
  await until("registered", () => !state().includes("|-|0|"), 10_000);
  check("registered within 10 s after a broker appears", performance.now() - began < 10_000);
  check("a tool call works then", (await a.identify()).length === 8);
  await a.stop();

  await box.stopBroker();
  writeFileSync(config, `{"broker":"http://office:7888"`);
  const b = box.prepare("b", { identify: false });
  await b.start();
  const { text, isError } = await b.toolResult("cct_check_messages");
  check("damaged config.json: no local broker", !box.brokerAlive && isError);
  same("  and the agent hears why", text, `CCT: the broker at ${box.url} is not reachable. Stored messages are kept. Go on with your work; delivery resumes by itself. `
    + `No broker was started here: ${config} is damaged, so it is not known where the broker runs. Repair or delete it, then restart this session.`);
  await b.stop();
  writeFileSync(config, "{}");
  await b.start();
  check("a readable one: the session starts its broker", /^[0-9a-f]{8}$/.test(await b.identify()) && box.brokerAlive);
  await box.close();
}

console.log("--- The end");
{
  const box = await sandbox();
  await box.startBroker();
  const a = await box.agent("sender");
  const files = (id: string) => ["sessions", "pidmaps", "flags"].flatMap((folder) => readdirSync(join(box.dir, folder)).filter((name) => {
    try { return readFileSync(join(box.dir, folder, name), "utf8").includes(id) || name.includes(id); } catch { return false; }
  })).filter((name) => !name.endsWith(".handed"));
  const online = async (id: string) => (await a.tool("cct", { action: "peers" })).split("\n").find((line) => line.includes(`[${id}]`))?.includes("offline") === false;
  let n = 0;
  for (const how of ["EOF", "claude-exit", "SIGKILL"] as const) {
    const b = await box.agent(`b-${how}`), { id } = b;
    await surface.send(a, id, `tok-${++n}-end`);
    const first = await surface.check(b);
    same(`${how}: the message was shown`, first.tokens.join(), String(n));
    const ms = await timed(b.stop(how));
    if (how !== "SIGKILL") {
      check("  ended before the program kills it", ms < 700, `${ms} ms`);
      same("  no file is left that says it runs", files(id).join(), "");
      check("  offline at once", !await online(id));
    }
    await surface.send(a, id, `tok-${++n}-end`);
    await b.start();
    same("  the same identity afterwards", await b.identify(), id);
    const again = await surface.check(b);
    same("  what was shown less than 5 s before comes again, marked, with the new message", `${again.tokens}|${again.markedRepeat}`, `${n - 1},${n}|${n - 1}`);
    check("  nothing of the ended process is left", !readdirSync(join(box.dir, "sessions")).some((name) => name.endsWith(".handed") && readFileSync(join(box.dir, "sessions", name), "utf8").includes(id) && !name.startsWith(`${b.serverPid}.`)));
    await b.stop();
  }

  const b = await box.agent("b-silent");
  process.kill(box.brokerPid, "SIGSTOP");   // A broker that does not answer, for example after a lost network.
  const ms = await timed(b.stop("claude-exit"));
  process.kill(box.brokerPid, "SIGCONT");
  check("a silent broker holds up the end by at most 0.3 s", ms < 700, `${ms} ms`);
  same("  the state file is gone", readdirSync(join(box.dir, "sessions")).filter((name) => name.endsWith(`.${b.serverPid}.state`)).length, 0);

  const c = await box.agent("c-host"), pid = c.serverPid;
  await c.killHost();
  await until("the server ends with its program", () => { try { process.kill(pid, 0); return false; } catch { return true; } }, 8_000);
  check("SIGKILL of the program: the server ends too", true);

  console.log("--- One conversation in two windows");
  const one = await box.agent("twin"), two = await box.agent("twin");
  same("one identity", one.id, two.id);
  check("status tells it", (await one.tool("cct", { action: "status" })).includes(`This session is also open in process ${two.host.pid}. A message goes to the one that reads first.`));
  await two.stop();
  check("the other one goes on after its end", await online(one.id) && existsSync(join(box.dir, "sessions", `${one.host.pid}.${one.serverPid}.state`)));
  await box.close();
}
finish();
