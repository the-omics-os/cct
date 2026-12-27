// Pools with the real broker program: forming a team of eight, six processes that want the same tasks while the broker is killed, and
// sessions with their own servers whose pool is closed.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish } from "../harness/check.ts";
import { program, REPO, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const box = await sandbox();
await box.startBroker();
const sql = <T>(query: string, ...params: string[]): T[] => { const db = new DatabaseSync(join(box.dir, "cct.db"), { readOnly: true }); try { return db.prepare(query).all(...params) as T[]; } finally { db.close(); } };
const register = async (name: string) => { const { data } = await box.post("/register", { pid: process.pid, pid_start: name, cwd: "/", session_key: name, name }); return { peer_id: data.id as string, peer_secret: data.secret as string }; };
const wait = async (auth: object, name: string) => (await box.post("/message/wait", { ...auth, pid: process.pid, pid_start: name, timeout_ms: 0 })).data;

console.log("--- Eight members");
const names = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"], lead = await register("lead"), members = await Promise.all(names.map(register));
{
  const before = sql("SELECT id FROM messages").length;
  await box.post("/pool/create", { ...lead, name: "team", purpose: "Ship it" });
  const invited = await box.post("/pool/invite", { ...lead, pool_name: "team", peers: names });
  check("two calls make the team", invited.data.members === 8 && invited.data.targets.every(({ result }: any) => result === "added"), JSON.stringify(invited));
  const waits = await Promise.all(members.map((member, i) => wait(member, names[i])));
  check("seven stored notices, and nothing that stops or starts anybody", sql("SELECT id FROM messages").length - before === 7 && waits.every(({ unread, items, notices, pools }) => unread.total === 0 && !items.length && notices === 1 && pools === 1));
}

for (const command of ["pools", "status"]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [...program(REPO, "cli"), command], { env: box.env, encoding: "utf8" });
  check(`cct ${command} shows it`, status === 0 && /team .*Ship it .*lead.*m1/.test(stdout), stdout + stderr);
}

console.log("--- Six processes, sixty tasks");
{
  // Each process asks for every task in an order of its own, and asks again when no answer came.
  const code = `
    const [url, token, id, secret, shift] = process.argv.slice(1), answers = {};
    let lost = 0;
    const claim = async (task) => {
      for (;;) try {
        const response = await fetch(url + "/pool/claim", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-CCT-Version": "0.3.0" },
          body: JSON.stringify({ peer_id: id, peer_secret: secret, pool_name: "team", task }) });
        return (await response.json()).data;
      } catch { lost++; await new Promise((ok) => setTimeout(ok, 50)); }
    };
    for (let i = 0; i < 60; i++) {
      const task = "task " + (i * 7 + Number(shift) * 10) % 60;
      const { claimed, owner_id } = await claim(task);
      answers[task] = { claimed, owner_id };
      console.log("answer");
      await new Promise((ok) => setTimeout(ok, 5));
    }
    console.log(JSON.stringify({ lost, answers }));
    process.exit(0);`;
  let answered = 0;
  const running = members.slice(0, 6).map(({ peer_id, peer_secret }, i) => new Promise<{ lost: number; answers: Record<string, { claimed: boolean; owner_id: string }> }>((ok, fail) => {
    const child = spawn(process.execPath, ["-e", code, box.url, box.token, peer_id, peer_secret, String(i)], { env: box.env, stdio: ["ignore", "pipe", "inherit"] });
    box.record(child.pid!);
    let out = "";
    child.stdout.on("data", (data) => { out += data; answered += String(data).split("answer\n").length - 1; });
    child.on("close", (code) => (code ? fail(new Error(`exit ${code}`)) : ok(JSON.parse(out.trim().split("\n").at(-1)!))));
  }));
  await until("a third of the answers is there", () => answered >= 120);
  await box.stopBroker("SIGKILL");
  await box.startBroker();
  const results = await Promise.all(running);
  const owners = new Map(sql<{ task: string; owner_id: string }>("SELECT task, owner_id FROM pool_claims").map(({ task, owner_id }) => [task, owner_id]));
  const mine = results.map(({ answers }, i) => Object.entries(answers).filter(([task, { claimed }]) => claimed && owners.get(task) === members[i].peer_id).length);
  check("the kill hit them in the middle", results.some(({ lost }) => lost > 0));
  check("every task has one owner", owners.size === 60);
  check("exactly that one was told that it has it", mine.reduce((a, b) => a + b) === 60 && results.every(({ answers }, i) => Object.values(answers).filter(({ claimed }) => claimed).length === mine[i]), mine.join());
  check("and all others who it is", results.every(({ answers }) => Object.entries(answers).every(([task, { owner_id }]) => owner_id === owners.get(task))));
  check("each of them got some", mine.every((count) => count > 0), mine.join());
  check("nobody got a message about it", (await Promise.all(members.map((member, i) => wait(member, names[i])))).every(({ unread }) => unread.total === 0));
}

console.log("--- Sessions with a server");
{
  const a = await box.agent("a"), b = await box.agent("b"), silent = async (agent: typeof a) => { const { code, stdout } = await agent.hook("hook.sh", '{"tool_name":"Bash"}\n'); return code === 0 && !stdout.trim(); };
  await surface.create(a, "crew");
  await surface.join(b, "crew");
  check("a join stops nobody", await silent(a) && await silent(b));
  check("a message to the pool arrives", (await surface.send(a, "@crew", "tok-1-end")).ok && (await surface.check(b)).tokens.join() === "1");
  await box.stopBroker("SIGKILL");
  await box.startBroker();
  check("also after a new broker has started", (await surface.send(b, "@crew", "tok-2-end")).ok && (await surface.check(a)).tokens.join() === "2");
  const closed = await box.post("/pool/close", { peer_id: "cli", pool_name: "crew", reason: "All done" });
  check("the command line closes the pool", closed.data.members === 2, JSON.stringify(closed));
  check("both read it at their next check, and nothing stops them before", await silent(a) && await silent(b) && (await Promise.all([a, b].map((agent) => surface.check(agent)))).every(({ text }) => text.includes('Pool crew was closed by cli. Reason: "All done"')));
  const late = await surface.send(a, "@crew", "tok-3-end");
  check("whoever still writes to it learns that it has ended", !late.ok && late.text.includes('Pool "crew" has ended.'), late.text);
}
await box.close();
finish();
