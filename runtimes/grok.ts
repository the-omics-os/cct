// grok. It has no hook beside an idle session, so its agent starts a monitor: wait.sh --follow prints a line for each new message.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SESSIONS_DIR } from "../shared/constants.ts";
import { HOOK_LINK, PKG_ROOT } from "../shared/paths.ts";
import { changedAt, note } from "../session/files.ts";
import { alive, commandLine, isOneShot } from "../session/host.ts";
import { HEAD } from "../session/texts.ts";
import type { HostProcess, Runtime, Wake } from "./types.ts";

const instructions = (dir: string) => [
  HEAD,
  `When you are idle, only a monitor can wake you. While you are in a pool or expect an answer, keep one running: monitor tool, persistent true, command bash "${dir}/wait.sh" --follow. Each line it prints is a new message, neither an error nor a loop.`,
  `While you work, a note "CCT: N unread message(s)" may come before a tool call or hold your turn end once. That is normal: read them, then go on.`,
  "In a one-shot run (grok -p) start no monitor.",
].join("\n");

export function grok(host: HostProcess): Runtime {
  const { env } = process, waiter = join(SESSIONS_DIR, `${host.pid}.waiter`), command = commandLine(host.pid);
  const off = isOneShot(command) || /\s--prompt(=|\s|$)/.test(command) ? "one-shot run" : env.CCT_WAKE === "0" ? "CCT_WAKE=0" : "";
  // The ID becomes a field of the pidmap, which the status line reads.
  const id = /^[A-Za-z0-9_-]{1,150}$/.exec(env.GROK_SESSION_ID ?? "")?.[0] ?? "";

  function wake(): Wake {
    if (off) return "-";
    const pid = changedAt(waiter) > host.startedAt ? Number(note(waiter)) : 0;
    return pid && alive(pid) ? "1" : "0";
  }

  return {
    name: "grok",
    host,
    namePrefix: "grok",
    tools: "three",
    instructions: instructions(existsSync(HOOK_LINK) ? HOOK_LINK : PKG_ROOT),
    chat: () => ({ id, cleared: false }),
    sessionKey: (chat) => `grok:${chat}`,
    fileKey: () => String(host.pid),
    // Not in the form of Claude's: grok also runs the hooks of Claude, and those of 0.2.x would then refuse its tool calls.
    pidmapFile: () => `grok_${host.pid}_${host.pidStart}`,
    pidmapExtra: (chat) => chat,
    wake,
    wakeText: () => (off ? `off, ${off}` : wake() === "1" ? "ready" : "not ready, no monitor runs"),
  };
}
