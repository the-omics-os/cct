// test: cases v0.2.4; v0.2.10
// The command line of an old release with the new broker, as it is typed: names are looked up by their beginning, nothing sends a token.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { check, finish } from "../harness/check.ts";
import { program, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10");
const box = await sandbox();
writeFileSync(join(box.dir, "config.json"), '{"strict": false}');   // As on an upgraded database.
await box.startBroker();
const cct = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [...program(OLD, "cli"), ...args], { env: box.checked(box.env), cwd: box.work, encoding: "utf8" });
  return { status, text: stdout + stderr };
};
const prints = (name: string, args: string[], text: RegExp, status = 0) => { const answer = cct(...args); return check(name, answer.status === status && text.test(answer.text), `${answer.status} ${answer.text}`); };
const register = async (name: string, pid: number) => {
  const { data } = await box.post("/register", { pid, pid_start: "x", cwd: "/work", session_key: name, name, name_is_explicit: true });
  return { peer_id: data.id as string, peer_secret: data.secret as string };
};
const inbox = async (auth: object) => (await box.post("/message/inbox", auth)).data.messages.map(({ body, from_name }: any) => `${from_name}: ${body}`).join();

const api = await register("api", 900_001), other = await register("api-2", 900_002), builder = await register("builder", 900_003);
await box.post("/service/register", { id: "browser", name: "Browser", type: "http", url: "http://localhost:1/mcp" });
await box.post("/unregister", { ...api, pid: 900_001, pid_start: "x" });

prints("status", ["status"], /Status: +ok\nPeers: +2\nPools: +0[\s\S]*builder \([0-9a-f]{8}\)/);
prints("status as JSON", ["status", "--json"], /"running": true,\s+"peers": 2,\s+"pools": 0/);
prints("peers", ["peers"], /api-2 [\s\S]*api +[0-9a-f]{8} [\s\S]*\[OFFLINE since/);
prints("pool create", ["pool", "create", "team", "--purpose", "Ship it"], /^Pool "team" created \([0-9a-f]{8}\)\./);
prints("a name with a space is refused", ["pool", "create", "my team"], /Error: Pool names are /, 1);
prints("pool invite, by name", ["pool", "invite", "builder", "team"], /^Invited builder to pool "team"\./);
prints("pools", ["pools"], /team +Ship it +builder\(member\) +active/);
prints("send by the beginning of a name", ["send", "build", "hello", "there"], /^Message sent \(id: \d+\)\./);
prints("broadcast", ["broadcast", "team", "for", "all"], /^Broadcast to "team" \(1 recipients\)\./);
check("both arrive", (await inbox(builder)).endsWith("cli: hello there,cli: for all"), await inbox(builder));
prints("send to an offline name that begins another one", ["send", "api", "for api"], /^Message sent/);
check("reaches exactly that one, when it returns", (await inbox(api)) === "cli: for api" && (await inbox(other)) === "");
prints("services", ["services"], /browser +Browser +http/);
prints("messages: the log needs the token, and the command says so", ["messages"], /^Error: unauthorized/, 1);
prints("start finds the new broker", ["start"], /^Broker is already running\./);
prints("kill", ["kill"], /^Killed broker \(1 process\)\./);
await until("the broker ends", () => !box.brokerAlive);
await box.close();
finish();
