// broker.log: one line per event. Never message bodies, summaries, pool purposes, tokens, secrets or request bodies.
import { appendFileSync, renameSync, statSync } from "node:fs";
import { BROKER_LOG_PATH } from "../shared/constants.ts";

const MAX_BYTES = 5 * 1_048_576;
const REJECT_INTERVAL_MS = 60_000;

/** The last line with the level "error", for GET /status. */
export let lastError: string | null = null;

type Fields = Record<string, string | number | null | undefined>;

export function log(level: "info" | "warn" | "error", event: string, fields: Fields = {}): void {
  // Names come from peers: whatever could break the line or look like another field is quoted.
  const values = Object.entries(fields).filter(([, value]) => value != null)
    .map(([key, value]) => ` ${key}=${/^[\w.:@/+~-]+$/.test(String(value)) ? value : JSON.stringify(String(value))}`);
  const line = `${new Date().toISOString()} ${level} event=${event}${values.join("")}`;
  if (level === "error") lastError = line;
  try {
    if ((statSync(BROKER_LOG_PATH, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(BROKER_LOG_PATH, `${BROKER_LOG_PATH}.1`);
    appendFileSync(BROKER_LOG_PATH, `${line}\n`, { mode: 0o600 });
  } catch {} // The broker works without a log, for example on a full disk.
}

/** `where` is a route or a task. The message of an error can quote a request, so it is not written. */
export function logError(error: unknown, where: string): void {
  const { name, errcode } = error as Error & { errcode?: number };
  log("error", "error", { class: name, sqlite: errcode, where });
}

const rejected = new Map<string, number>();

/** The first refusal of a kind is written at once, those of the next minute as one line with their number. */
export function logRejected(event: "auth-reject" | "origin-reject", code: string): void {
  const more = rejected.get(code);
  if (more !== undefined) return void rejected.set(code, more + 1);
  rejected.set(code, 0);
  log("warn", event, { code, count: 1 });
  setTimeout(() => {
    const count = rejected.get(code);
    rejected.delete(code);
    if (count) log("warn", event, { code, count });
  }, REJECT_INTERVAL_MS).unref();
}
