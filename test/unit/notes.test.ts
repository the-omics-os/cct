// The notes that hooks, waiters and servers leave for each other. Two waiters are woken by the same message, so one often reads in the very
// moment in which the other writes. An empty answer would mean "nothing noted", and a message would be announced twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { note } from "../../session/files.ts";

const common = fileURLToPath(new URL("../../hook-common.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "cct-notes-"));
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const bash = (script: string) => new Promise<string>((resolve, reject) => {
  let out = "";
  const child = spawn("/bin/bash", ["-c", `. "${common}"; F="${file}"; ${script}`], { stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH, HOME: dir } });
  child.stdout.on("data", (data) => { out += data; });
  child.once("error", reject).once("exit", (code) => (code ? reject(new Error(`exit ${code}`)) : resolve(out.trim())));
});
const file = join(dir, "told");

test("a note is never read empty or mixed while it is replaced, by a shell and by a server", async () => {
  writeFileSync(file, "10\n");
  let writing = true, looks = 0;
  const seen = new Set<string>();
  const writer = bash(`for ((i = 0; i < 12000; i++)); do put "$F" "3.DM:2,billing:1"; put "$F" 11; put "$F" 10; done`).finally(() => { writing = false; });
  const reader = bash(`declare -i bad=0; for ((i = 0; i < 12000; i++)); do get "$F"; case "$G" in 10|11|3.DM:2,billing:1) ;; *) bad+=1 ;; esac; done; echo $bad`);
  while (writing) {
    for (let i = 0; i < 50; i++, looks++) seen.add(note(file));
    await new Promise((resolve) => setImmediate(resolve));
  }
  await writer;
  assert.equal(await reader, "0", "read by a shell");
  assert.ok(looks > 1_000);
  assert.deepEqual([...seen].filter((text) => !["10", "11", "3.DM:2,billing:1"].includes(text)), [], "read by a server");
});

test("only the first line counts: the rest of a longer old text can stand behind it", async () => {
  assert.equal(await bash(`put "$F" "chat-1|prompt"; put "$F" "c|back"; get "$F"; echo "$G"`), "c|back");
  assert.equal(note(file), "c|back");
  assert.ok(readFileSync(file, "utf8").startsWith("c|back\n"));
  assert.equal(await bash(`clear "$F"; get "$F"; echo "[$G]"; put "$F" 7; num "$F"; echo "$G"`), "[]\n7");
});
