// Which CCT identity an os session has: that of its session ID, in every server and program that serves it.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const box = await sandbox();
await box.startBroker();
const marker = (a: { host: { pid: number } }) => join(box.dir, "pidmaps", `os_session_${a.host.pid}`);
/** Those that are online. */
const peers = async () => (await box.post("/list-peers")).data as { id: string; name: string }[];

const a = await box.agent("session-1", { runtime: "os" }), id = a.id;
const [me] = await peers();
check("the name begins with os-", me.id === id && /^os-/.test(me.name), me.name);
check("the pidmap of the session names the peer", readFileSync(join(box.dir, "pidmaps/os_session-1"), "utf8").startsWith(`${id}|${me.name}|`));
await a.stop();
check("the server leaves the marker of the extension alone", existsSync(marker(a)));
await a.start();
check("a new server in the same program is the same peer", a.id === id);
const second = await box.agent("session-1", { runtime: "os", host: a });
check("a second server of the session is the same peer", second.id === id && (await peers()).length === 1);
await a.host.quit();
await until("both servers have left", async () => !(await peers()).length);

const again = await box.agent("session-1", { runtime: "os" });
check("the resumed session in a new program is the same peer", again.id === id);
writeFileSync(marker(again), "session-2");
const other = await again.identify();
check("another session in the same program is another peer", other !== id);
await surface.send(await box.agent("sender"), other, "for session 2");
await until("the feed of session 2", () => existsSync(join(box.dir, "flags", `${other}.os-inbox`)));
check("the files of the session that was left are gone", !existsSync(join(box.dir, "flags", `${id}.os-inbox`)) && !existsSync(join(box.dir, "pidmaps/os_session-1")));
writeFileSync(marker(again), "session-1");
check("back in the first session it is the first peer", await again.identify() === id);
await again.host.quit();

const bare = box.prepare("session-3", { runtime: "os" });
await bare.startHost();
rmSync(marker(bare));
await bare.start();   // Answers after 10 s: until then the extension could still tell the session.
check("without the extension the session still gets an identity", /^[0-9a-f]{8}$/.test(bare.id) && ![id, other].includes(bare.id));
const lone = bare.id;
writeFileSync(marker(bare), "session-3");
const third = await bare.identify();
check("when the extension comes later, the session gets the identity of its ID", ![id, other, lone].includes(third) && readFileSync(join(box.dir, "pidmaps/os_session-3"), "utf8").startsWith(`${third}|`), `${lone} ${third}`);
await until("the first identity has left", async () => !(await peers()).some((peer) => peer.id === lone));
await box.close();
finish();
