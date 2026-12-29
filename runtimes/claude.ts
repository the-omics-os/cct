// Claude Code. Its hooks tell the session ID, refuse a tool call once when there is mail, and start an idle session through wait.sh.
import { basename, join } from "node:path";
import { SESSIONS_DIR } from "../shared/constants.ts";
import { claudeWakeInstalled } from "../shared/hook-table.ts";
import { changedAt, note } from "../session/files.ts";
import { commandLine, hasTerminal, isOneShot } from "../session/host.ts";
import { HEAD, REFUSED_ONCE, WOKEN } from "../session/texts.ts";
import type { Chat, HostProcess, Runtime, Wake } from "./types.ts";

/** The hook that tells the session ID runs shortly before this server starts, or shortly after. */
const HOOK_MS = 3_000;

const WITH_WAKE = [
  HEAD, WOKEN,
  "Such a turn begins with a line like: New CCT mail, not an error: message #12 arrived.",
  REFUSED_ONCE,
  "Messages arrive by themselves: use no cron, no polling and no background command for CCT.",
].join("\n");
const WITHOUT_WAKE = [
  HEAD,
  `Nothing wakes you here when you are idle. While you are in a pool or expect an answer, keep one cron job: CronCreate, "*/1 * * * *", prompt "Call cct_check_messages and act on new messages."`,
  "Delete it when you expect no more messages. In a one-shot run (claude -p) create none.",
  REFUSED_ONCE,
].join("\n");
const NO_CRON = "CCT 0.3 needs no cron. If a cron job calls cct_check_messages, delete it (CronList, CronDelete).";

/** Why this session is never started, or "". wait.sh makes the same tests: a waiter would keep a run without a user alive for ever. */
function never(host: HostProcess): string {
  if (isOneShot(commandLine(host.pid))) return "one-shot run";
  if (!hasTerminal(host.tty)) return "no terminal";
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== "cli") return "this program cannot be woken";
  return process.env.CCT_WAKE === "0" ? "CCT_WAKE=0" : "";
}

export function claude(host: HostProcess): Runtime {
  const { env } = process, cwd = process.cwd(), start = Date.now(), file = (kind: string) => join(SESSIONS_DIR, `${host.pid}.${kind}`);
  const off = never(host), hooks = claudeWakeInstalled(cwd);
  const waited = () => changedAt(file("waiter")) > host.startedAt;   // a waiter ran, so a turn has ended
  let noted = false, told: Chat | undefined;

  function chat(): Chat | null {
    const [id, source] = changedAt(file("session")) > host.startedAt ? note(file("session")).split("|") : [""];
    if (id) told = { id, cleared: source === "clear" };
    // The hook empties the file before it writes, and on a full disk it stays empty. The environment may name another session.
    if (told) return told;
    // The environment names the session of the program start, which is another one after --continue.
    if (hooks && Date.now() - start < HOOK_MS) return null;
    return { id: env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || "", cleared: false };
  }
  function wake(): Wake {
    if (off || note(file("hold")) === "esc") return "-";
    return waited() ? "1" : "0";
  }

  return {
    name: "claude",
    host,
    // Only such names appear in texts for agents, together with the four characters that are added.
    namePrefix: basename(cwd).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 35) || "claude",
    tools: "three",
    instructions: !off && hooks ? WITH_WAKE : WITHOUT_WAKE,
    chat,
    sessionKey: (id) => id,
    fileKey: () => String(host.pid),
    pidmapFile: () => `${host.pid}_${host.pidStart}`,
    wake,
    wakeText() {
      if (off) return `off, ${off}`;
      const now = wake();
      return now === "1" ? "ready" : now === "-" ? "on hold until your user writes" : `not ready, ${hooks ? "no turn has ended yet" : "the CCT hooks are not installed"}`;
    },
    checkNote(wasOld) {
      if (noted || !wasOld || !waited()) return undefined;
      noted = true;
      return NO_CRON;
    },
  };
}
