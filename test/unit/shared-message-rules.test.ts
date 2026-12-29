import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASIDE_KEEP, ASIDE_OVER, MAX_TASK_BYTES, PAGE_BYTES, PAGE_ROWS, blocks, isPoolName, isTaskName, setAside, suggestPoolName, takePage, taskKey,
  urgencyFor, wakes,
} from "../../shared/message-rules.ts";

const item = (over: object = {}) => ({ msg_type: "chat", from_id: "3eee7a37", pool_id: null as string | null, urgency: null as "now" | "next" | null, ...over });

test("only chat messages of peers block", () => {
  assert.equal(blocks(item()), true);
  assert.equal(blocks(item({ urgency: "next" })), true);
  assert.equal(blocks(item({ from_id: "cli" })), true);
  assert.equal(blocks(item({ from_id: "system", msg_type: "pool_invite" })), false);
  assert.equal(blocks(item({ from_id: "system" })), false);
  assert.equal(blocks(item({ msg_type: "service_event" })), false);
});

test("which message starts an idle agent, for every runtime", () => {
  const pool = { pool_id: "9f3a1c22" };
  const table: [string, object, { others: boolean; os: boolean }][] = [
    ["DM, now", { urgency: "now" }, { others: true, os: true }],
    ["DM, old sender", {}, { others: true, os: true }],
    ["DM, next", { urgency: "next" }, { others: false, os: false }],
    ["pool, now", { ...pool, urgency: "now" }, { others: true, os: true }],
    ["pool, old sender", pool, { others: true, os: false }],
    ["pool, next", { ...pool, urgency: "next" }, { others: false, os: false }],
    ["directed, next", { ...pool, to_id: "624a308b", urgency: "next" }, { others: false, os: false }],
    ["notice", { ...pool, from_id: "system", msg_type: "pool_invite" }, { others: false, os: false }],
    ["service event", { msg_type: "service_event", urgency: "now" }, { others: false, os: false }],
  ];
  for (const [name, over, expected] of table) {
    for (const runtime of ["claude", "codex", "grok"]) assert.equal(wakes(item(over), runtime), expected.others, `${name}, ${runtime}`);
    assert.equal(wakes(item(over), "os"), expected.os, `${name}, os`);
  }
});

test("a broadcast of an agent has no default urgency, everything else is now", () => {
  assert.equal(urgencyFor(undefined, false, "3eee7a37"), "now");
  assert.equal(urgencyFor(undefined, false, "cli"), "now");
  assert.equal(urgencyFor(undefined, true, "cli"), "now");
  assert.equal(urgencyFor(undefined, true, "3eee7a37"), null);
  for (const broadcast of [true, false]) assert.equal(urgencyFor("next", broadcast, "3eee7a37"), "next");
});

test("pool names", () => {
  for (const name of ["a", "feature-login", "9.x_Y", "a".repeat(64)]) assert.equal(isPoolName(name), true, name);
  for (const name of ["", "-a", ".a", "a b", "a/b", "a~b", "a\n", "é", "a".repeat(65), undefined, 7]) assert.equal(isPoolName(name), false, String(name));
  assert.equal(suggestPoolName("Feature login!"), "Feature-login");
  for (const name of ["", "...", "@team", "x".repeat(63) + " y", "a\nb", "日本"]) assert.equal(isPoolName(suggestPoolName(name)), true, name);
});

test("task names that mean the same have the same key", () => {
  for (const name of ["Login page", " login_page ", "LOGIN -- page", "login\tpage"]) assert.equal(taskKey(name), "login-page", name);
  assert.notEqual(taskKey("login page 2"), "login-page");
  assert.equal(isTaskName("é".repeat(MAX_TASK_BYTES / 2)), true);
  for (const name of ["é".repeat(MAX_TASK_BYTES / 2) + "x", "", "  ", undefined]) assert.equal(isTaskName(name), false);
});

const backlog = (count: number, over: object = {}, first = 1) => Array.from({ length: count }, (_, i) =>
  ({ message_id: first + i, pool_id: "9f3a1c22" as string | null, pool_name: "billing", broadcast: true, body: "x", ...over }));

test("old broadcasts are set aside only above the limit", () => {
  assert.deepEqual(setAside(backlog(ASIDE_OVER)).set_aside, []);
  assert.equal(setAside(backlog(ASIDE_OVER)).rest.length, ASIDE_OVER);
  for (const count of [ASIDE_OVER + 1, 2_000]) {
    const { rest, set_aside } = setAside(backlog(count));
    assert.deepEqual(rest.map((m) => m.message_id), backlog(ASIDE_KEEP, {}, count - ASIDE_KEEP + 1).map((m) => m.message_id));
    assert.deepEqual(set_aside, [{ pool_id: "9f3a1c22", pool_name: "billing", count: count - ASIDE_KEEP, first_id: 1, last_id: count - ASIDE_KEEP }]);
  }
});

test("direct messages, directed messages and other pools are never set aside", () => {
  const directed = backlog(200, { broadcast: false }, 1_000);
  const quiet = backlog(ASIDE_OVER, { pool_id: "1a2b3c4d", pool_name: "browser" }, 2_000);
  const { rest, set_aside } = setAside([...backlog(60), ...directed, ...quiet]);
  assert.equal(set_aside.length, 1);
  assert.equal(rest.length, ASIDE_KEEP + directed.length + quiet.length);
  assert.deepEqual([...rest].sort((a, b) => a.message_id - b.message_id), rest);
});

test("a page ends at the row or byte limit and holds at least one message", () => {
  assert.deepEqual(takePage([]), { page: [], waiting: 0 });
  const small = takePage(backlog(100));
  assert.equal(small.page.length, PAGE_ROWS);
  assert.equal(small.waiting, 100 - PAGE_ROWS);
  const big = takePage(backlog(10, { body: "x".repeat(6_000) }));
  assert.equal(big.page.length, Math.floor(PAGE_BYTES / 6_200));
  assert.deepEqual(takePage(backlog(2, { body: "\n".repeat(65_000) })).waiting, 1);
  assert.equal(takePage(backlog(5), 2).page.length, 2);
  assert.equal(takePage(backlog(5), 40, 0).page.length, 1);
});
