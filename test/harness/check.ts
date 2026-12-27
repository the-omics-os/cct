// Result lines and exit codes of a test file: 0 all passed, 1 a failure, 2 something was skipped.
// test/run.mjs reads the lines "PASS <name>", "FAIL <name>" and "SKIP <name>: <reason>".
let passed = 0, failed = 0, skipped = 0;
export const failures = () => failed;

export function check(name: string, ok: unknown, detail = ""): boolean {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? `\n     ${detail.replaceAll("\n", "\n     ")}` : ""}`);
  return !!ok;
}

export function skip(name: string, reason: string): void {
  skipped++;
  console.log(`SKIP ${name}: ${reason}`);
}

/** Last statement of a test file. A file without a single check did not test anything and fails. */
export function finish(): never {
  console.log(`${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed || !passed && !skipped ? 1 : skipped ? 2 : 0);
}
