// The one database connection of the broker, and what every module needs to work with it.
import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { ErrorCode, ErrorDetails } from "../shared/types.ts";
import { logError } from "./log.ts";

/** Wall clock in ms. Tests replace it. */
export let now: () => number = Date.now;
export function setClock(clock: () => number): void { now = clock; }
export const iso = (ms = now()): string => new Date(ms).toISOString();

export let db: DatabaseSync;

export function openDb(path: string): void {
  // Brokers of 0.2.x left these files readable for other accounts.
  for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
  db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
}

export type Params = SQLInputValue[] | [Record<string, SQLInputValue>, ...SQLInputValue[]];
const statements = new Map<string, StatementSync>();

function statement(sql: string): StatementSync {
  let prepared = statements.get(sql);
  if (!prepared) statements.set(sql, prepared = db.prepare(sql));
  return prepared;
}

// Statements are kept, so values belong into parameters and never into the text.
export const get = <T>(sql: string, ...params: Params): T | undefined => statement(sql).get(...params as SQLInputValue[]) as T | undefined;
export const all = <T>(sql: string, ...params: Params): T[] => statement(sql).all(...params as SQLInputValue[]) as T[];
/** Returns the number of changed rows. */
export const run = (sql: string, ...params: Params): number => Number(statement(sql).run(...params as SQLInputValue[]).changes);

let inTx = false;
const touched = new Set<string>();
let onCommit: (peerIds: string[]) => void = () => {};

/** Marks a peer whose unread messages or pools change in the running transaction, so that its parked waits are looked at. */
export function touch(peerId: string): void {
  if (!inTx) throw new Error("touch() outside of a transaction");
  touched.add(peerId);
}

/** Called after each commit with the peers that were marked in it. */
export function afterCommit(listener: (peerIds: string[]) => void): void { onCommit = listener; }

/** Runs `work` in one transaction. Inside another one it becomes a part of that. */
export function tx<T>(work: () => T): T {
  if (inTx) return work();
  db.exec("BEGIN IMMEDIATE");
  inTx = true;
  let result: T;
  try {
    result = work();
    db.exec("COMMIT");
  } catch (error) {
    touched.clear();
    try { db.exec("ROLLBACK"); } catch {} // SQLite has already rolled back, for example on a full disk.
    throw error;
  } finally {
    inTx = false;
  }
  const peerIds = [...touched];
  touched.clear();
  // The change is stored, so its caller must not see an error of somebody else's wait.
  if (peerIds.length) try { onCommit(peerIds); } catch (error) { logError(error, "after-commit"); }
  return result;
}

export const hasTable = (name: string): boolean => !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name);

/** A value of broker_meta; undefined also before the first migration. */
export function meta(key: string): string | undefined {
  return hasTable("broker_meta") ? get<{ value: string }>("SELECT value FROM broker_meta WHERE key = ?", key)?.value : undefined;
}

export function setMeta(key: string, value: string): void {
  run("INSERT INTO broker_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
}

/** A refusal that the caller gets as its answer. Everything else that is thrown becomes an internal error. */
export class Refused extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly details?: ErrorDetails, readonly status = 200) {
    super(message);
  }
}

/** Tests let the broker die at a certain point. */
export function crashPoint(name: "migrate" | "send-after-commit" | "ack-before-commit" | "wait-before-reply"): void {
  if (process.env.CCT_TEST_CRASH === name) process.kill(process.pid, "SIGKILL");
}
