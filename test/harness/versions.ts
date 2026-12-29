// Old versions as folders: `git archive` of a tag or commit, unpacked once into the temporary folder of the system.
// Nothing is checked out and nothing comes from the network; the dependencies are those of this checkout.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO } from "./env.ts";

/** The checkout folder of a ref, for example `exportRef("v0.2.10")`. */
export function exportRef(ref: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { maxBuffer: 64 * 2 ** 20 });
  const sha = git("rev-parse", "--verify", `${ref}^{commit}`).toString().trim();
  const cache = realpathSync(tmpdir()), dir = join(cache, `cct-ref-${sha.slice(0, 12)}`);
  if (existsSync(dir)) return dir;
  const fresh = mkdtempSync(`${dir}.`);
  // Through a file: the tar of macOS stops reading at the end mark, and the rest of the input would be an error.
  const archive = `${fresh}.tar`;
  git("archive", "--format=tar", "-o", archive, sha);
  execFileSync("tar", ["-xf", archive, "-C", fresh]);
  rmSync(archive);
  symlinkSync(realpathSync(join(REPO, "node_modules")), join(fresh, "node_modules"));
  try { renameSync(fresh, dir); } catch { rmSync(fresh, { recursive: true, force: true }); }   // Another test was faster.
  return dir;
}
