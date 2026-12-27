// The registry of external services. They send what they sent to 0.2.x, and the answers have not changed.
import { check, finish } from "../harness/check.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker(), old = { old: true };
const services = async () => (await broker.get("/services", old)).data as any[];
const entry = { id: "docx", name: "DOCX", type: "editor", url: "http://localhost:3000", metadata: '{"v":1}' };

check("register", JSON.stringify((await broker.post("/service/register", entry, old)).data) === '{"registered":true}');
const [first] = await services();
check("the entry", Object.keys(first).sort().join() === "id,last_health,metadata,name,registered_at,registered_by,status,type,url" && first.status === "healthy" && first.metadata === entry.metadata && first.registered_by === null, JSON.stringify(first));
broker.awake(61_000);
check("after a minute of silence it is down", (await services())[0].status === "down");
check("a heartbeat", JSON.stringify((await broker.post("/service/heartbeat", { id: "docx" }, old)).data) === '{"acknowledged":true}');
check("brings it back and keeps the metadata", (await services())[0].status === "healthy" && (await services())[0].metadata === entry.metadata);
await broker.post("/service/heartbeat", { id: "docx", status: "busy", metadata: "{}" }, old);
check("a heartbeat may set both", (await services())[0].status === "busy" && (await services())[0].metadata === "{}");
await broker.post("/service/register", { id: "docx", name: "New", type: "editor" }, old);
const [again] = await services();
check("registering again replaces the entry", (await services()).length === 1 && again.name === "New" && again.url === null && again.registered_at === first.registered_at);
const unknown = await broker.post("/service/heartbeat", { id: "none" }, old), missing = await broker.post("/service/register", { id: "x" }, old);
check("an unknown service is told to register", !unknown.ok && unknown.error === "service not registered" && unknown.status === 200);
check("a missing field is named", missing.code === "bad_request" && missing.error!.includes('"name"'));
await broker.close();
finish();
