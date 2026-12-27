// `cct whoami`: which peer the session around this command is, read from the files its server wrote.
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

function pidStart(pid: number): string {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf-8").split(" ");
    if (fields[21]) return fields[21];
  } catch {}
  return ps("lstart", pid).replace(/\s+/g, "_");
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
    if (!start) continue;
    // grok has its own pidmap name, to keep it apart from the glob of Claude's hook.
    for (const name of [`${pid}_${start}`, `grok_${pid}_${start}`]) {
      const identity = readPidmap(join(PIDMAP_DIR, name));
      if (identity) return identity;
    }
  }
  return null;
}

function codexMarker(): LocalIdentity | null {
  let codexPid = 0;
  for (const pid of ancestors(process.ppid)) {
    const command = ps("command", pid);
    if (command.includes("/codex") || command.endsWith(" codex") || command.includes("@openai/codex")) { codexPid = pid; break; }
  }
  if (!codexPid) return null;
  try {
    for (const file of readdirSync(PIDMAP_DIR)) {
      const pid = file.startsWith("codex_mcp_") ? parseInt(file.slice("codex_mcp_".length), 10) : 0;
      if (!pid || ![...ancestors(pid)].includes(codexPid)) continue;
      const identity = readPidmap(join(PIDMAP_DIR, file));
      if (identity) return identity;
    }
  } catch {}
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
  const codexSession = process.env.CCT_CODEX_SESSION_ID ?? process.env.CODEX_SESSION_ID ?? process.env.CODEX_THREAD_ID;
  if (codexSession) {
    const path = join(PIDMAP_DIR, `codex_${codexSession}`);
    const identity = readPidmap(path);
    if (identity) return identity;
    const marker = codexMarker();
    if (marker) {
      try {
        writeFileSync(path, `${marker.peerId}|${marker.peerName ?? ""}`, { mode: 0o600 });
        chmodSync(path, 0o600);
      } catch {}
      return { ...marker, source: `${marker.source} -> ${path}` };
    }
  }
  return byAncestry();
}
