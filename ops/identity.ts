// `cct whoami`: which peer the session around this command is, read from the files its server wrote.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pidStart } from "../session/host.ts";
import { PIDMAP_DIR } from "../shared/constants.ts";

export type LocalIdentity = { peerId: string; peerName?: string; source: string };

function readPidmap(path: string): LocalIdentity | null {
  try {
    const [peerId, peerName] = readFileSync(path, "utf-8").trim().split("|");
    return peerId ? { peerId, peerName: peerName || undefined, source: path } : null;
  } catch {
    return null;
  }
}

function ps(field: string, pid: number): string {
  return spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)]).stdout?.toString().trim() ?? "";
}

const parentPid = (pid: number): number | null => {
  const parent = parseInt(ps("ppid", pid), 10);
  return parent && parent !== 1 ? parent : null;
};

/** The process itself and its ancestors, nearest first. */
function* ancestors(from: number): Generator<number> {
  let pid: number | null = from;
  for (let i = 0; pid && i < 12; i++) {
    yield pid;
    pid = parentPid(pid);
  }
}

function byAncestry(): LocalIdentity | null {
  for (const pid of ancestors(process.ppid)) {
    const start = pidStart(pid);
    // grok has its own pidmap name, to keep it apart from the glob of Claude's hook.
    for (const name of [`${pid}_${start}`, `grok_${pid}_${start}`]) {
      const identity = readPidmap(join(PIDMAP_DIR, name));
      if (identity) return identity;
    }
  }
  return null;
}

/** undefined: no os around this process. null: os, but without an identity yet; an outer peer is never borrowed. */
function osIdentity(): LocalIdentity | null | undefined {
  for (const pid of ancestors(process.ppid)) {
    const marker = join(PIDMAP_DIR, `os_session_${pid}`);
    try {
      const sessionId = readFileSync(marker, "utf8").trim();
      if (!/^[\w-]+$/.test(sessionId)) continue;
      const identity = readPidmap(join(PIDMAP_DIR, `os_${sessionId}`));
      return identity ? { ...identity, source: `${marker} -> ${identity.source}` } : null;
    } catch {}
  }
  return undefined;
}

export function localIdentity(): LocalIdentity | null {
  if (process.env.CCT_PEER_ID) {
    return { peerId: process.env.CCT_PEER_ID, peerName: process.env.CCT_PEER_NAME, source: "CCT_PEER_ID" };
  }
  const os = osIdentity();
  if (os !== undefined) return os;
  // A Codex server names its file by the chat, which is what the shell of that chat knows.
  for (const chat of [process.env.CODEX_SESSION_ID, process.env.CODEX_THREAD_ID]) {
    const identity = chat && readPidmap(join(PIDMAP_DIR, `codex_${chat}`));
    if (identity) return identity;
  }
  return byAncestry();
}
