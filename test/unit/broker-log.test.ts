// Lines of broker.log, and the source rule that keeps every change of messages and memberships visible to parked waits.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { check, finish } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";

const dir = mkdtempSync(join(tmpdir(), "cct-log-"));
process.env.CCT_DIR = dir;
const { log, logError, logRejected } = await import("../../broker/log.ts");
const lines = () => readFileSync(join(dir, "broker.log"), "utf8").split("\n").slice(0, -1).map((line) => line.replace(/^\S+ /, ""));

log("info", "register", { name: "lead/3eee7a37", version: null, port: 7888 });
log("info", "register", { name: "x\n2026-01-01T00:00:00.000Z error event=fake" });
check("a line has time, level, event and values", /^\d{4}-\d\d-\d\dT[\d:.]+Z info event=register name=lead\/3eee7a37 port=7888\n/.test(readFileSync(join(dir, "broker.log"), "utf8")));
check("a name cannot start a line of its own", lines().length === 2 && lines()[1] === String.raw`info event=register name="x\n2026-01-01T00:00:00.000Z error event=fake"`, lines()[1]);
check("the file is private", (statSync(join(dir, "broker.log")).mode & 0o777) === 0o600);
logError(new TypeError("quotes the body"), "POST /message/send");
check("an error is written without its message", lines()[2] === `error event=error class=TypeError where="POST /message/send"`, lines()[2]);

mock.timers.enable({ apis: ["setTimeout"] });
for (let i = 0; i < 5; i++) logRejected("origin-reject", "host");
logRejected("auth-reject", "unauthorized");
check("the first refusal of a kind is written at once", lines().slice(3).join() === "warn event=origin-reject code=host count=1,warn event=auth-reject code=unauthorized count=1", lines().slice(3).join());
mock.timers.tick(60_000);
check("the others of that minute as one line", lines().slice(5).join() === "warn event=origin-reject code=host count=4", lines().slice(5).join());
logRejected("auth-reject", "unauthorized");
check("then it starts again", lines().length === 7);
mock.timers.reset();
rmSync(dir, { recursive: true });
log("info", "nobody can write this");
check("a log that cannot be written is ignored", true);

// Push depends on touch(): who changes these tables elsewhere would leave a session waiting for the whole hold time.
const writers = (table: string) => readdirSync(join(REPO, "broker")).filter((file) => {
  const text = readFileSync(join(REPO, "broker", file), "utf8");
  return new RegExp(`(INSERT (OR \\w+ )?INTO|UPDATE|DELETE FROM) ${table}\\b(?! SET bounced_at)`).test(text);
}).join();
check("only messages.ts writes recipients and read marks", writers("message_recipients") === "messages.ts", writers("message_recipients"));
check("only pools.ts writes memberships", writers("pool_members") === "pools.ts", writers("pool_members"));
finish();
