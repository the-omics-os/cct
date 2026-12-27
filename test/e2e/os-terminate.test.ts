// `cct` with action "terminate" ends the os program itself, and nothing else.
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";

const box = await sandbox();
await box.startBroker();
const a = await box.agent("os-1", { runtime: "os" }), other = await box.agent("os-2", { runtime: "os" });
const cct = a.tools.find(({ name }) => name === "cct")!;
check("os has two tools", a.tools.map(({ name }) => name).join() === "cct_check_messages,cct");
// Seen in a live session: with the warning in the description of the tool, a model did not dare to use the tool at all.
check("the warning stands at the action, not at the tool", !/terminate|ends this/i.test(cct.description!) && cct.inputSchema.properties.action.description.includes("terminate(reason; ends this agent's own host session)"));
const text = await a.tool("cct", { action: "terminate", reason: "work is done" });
check("the agent gets an answer first", text === 'Terminating session: "work is done"', text);
await until("the program ends", () => !a.host.alive);
check("another os session goes on", other.host.alive && (await other.identify()) === other.id);
await box.close();
finish();
