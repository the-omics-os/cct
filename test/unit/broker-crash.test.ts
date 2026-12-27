// SIGKILL of the broker at the two moments that matter for a message: after it is stored, and before it counts as read.
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";

const box = await sandbox();
await box.startBroker();
const register = async (name: string) => { const { data } = await box.post("/register", { pid: process.pid, pid_start: name, cwd: "/", session_key: name, name }); return { peer_id: data.id, peer_secret: data.secret }; };
const a = await register("a"), b = await register("b"), message = { ...a, to: "b", body: "once", client_key: "key-1" };
const inbox = async () => (await box.post("/message/inbox", b)).data.messages as { message_id: number; body: string }[];
/** The call kills the broker; then one without the crash point starts. */
const crashes = async (point: string, call: () => Promise<unknown>) => {
  await box.startBroker({ env: { CCT_TEST_CRASH: point } });
  const failed = await call().then(() => false, () => true);
  await until("the broker is dead", () => !box.brokerAlive);
  await box.startBroker({ env: {} });
  return failed;
};

check("a send without an answer: the sender knows nothing", await crashes("send-after-commit", () => box.post("/message/send", message)));
const again = (await box.post("/message/send", message)).data, first = await inbox();
check("the same send again finds the stored message", again.duplicate === true && first.length === 1 && first[0].message_id === again.message_id, JSON.stringify(again));
check("a confirmation that is cut off", await crashes("ack-before-commit", () => box.post("/message/read", { ...b, message_ids: [again.message_id] })));
check("leaves the message unread", (await inbox()).length === 1);
check("and can be repeated", (await box.post("/message/read", { ...b, message_ids: [again.message_id] })).data.marked_read === 1 && (await inbox()).length === 0);
await box.close();
finish();
