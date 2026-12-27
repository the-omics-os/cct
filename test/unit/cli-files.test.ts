// atomicEdit and the ownership rule.
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { apply, atomicEdit, isOwnedFile, ownedScript, plan } from "../../ops/files.ts";
import { check, finish } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";

const dir = mkdtempSync(join(tmpdir(), "cct-files-"));
const file = join(dir, "c.json"), link = join(dir, "link.json");
const read = () => readFileSync(file, "utf8");
const names = (part: string) => readdirSync(dir).filter((name) => name.includes(part));
const add = { path: link, transform: (text: string | null) => (text?.includes("+") ? text : `${text ?? ""}+`) };
const grow = { path: link, transform: (text: string | null) => `${text}.` };

try {
  writeFileSync(file, "a");
  chmodSync(file, 0o640);
  symlinkSync(file, link);
  atomicEdit(add);
  check("a link stays a link and its target keeps its mode", lstatSync(link).isSymbolicLink() && read() === "a+" && (statSync(file).mode & 0o777) === 0o640);
  check("the backup holds the text before", names(".bak").length === 1 && readFileSync(join(dir, names(".bak")[0]), "utf8") === "a");
  check("an equal text writes nothing", atomicEdit(add) === false && names(".bak").length === 1);
  for (let i = 0; i < 8; i++) atomicEdit(grow);
  check("five backups are kept", names(".bak").length === 5);

  const before = read();
  let error = "";
  try { atomicEdit(grow, { beforeRename: () => { throw new Error("ENOSPC"); } }); } catch (e) { error = (e as Error).message; }
  check("a failure removes the temporary file and leaves the target", error === "ENOSPC" && read() === before && !names(".cct-tmp-").length);

  const killed = spawnSync(process.execPath, ["--import", pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href, "--input-type=module", "-e",
    `import { atomicEdit } from ${JSON.stringify(join(REPO, "ops/files.ts"))};
     atomicEdit({ path: ${JSON.stringify(file)}, transform: (t) => t + "x" }, { beforeRename: () => process.kill(process.pid, "SIGKILL") });`]);
  check("a process killed before the rename leaves the old file whole", killed.signal === "SIGKILL" && read() === before, String(killed.stderr));

  const planned = plan(grow);
  writeFileSync(file, "other");
  apply(planned);
  check("a change by another program in between is kept", read() === "other.", read());
  error = "";
  let n = 0;
  try { atomicEdit(grow, { beforeRename: () => writeFileSync(file, `busy${n++}`) }); } catch (e) { error = (e as Error).message; }
  check("a file that keeps changing is given up after three tries", error.includes("is being changed by another program") && n === 3, error);

  atomicEdit({ path: join(dir, "new"), transform: () => "1" });
  check("a new file is private", (statSync(join(dir, "new")).mode & 0o777) === 0o600);
  atomicEdit({ path: join(dir, "new"), transform: () => null });
  check("a removed file leaves a backup", !readdirSync(dir).includes("new") && names("new.cct-").length === 1);

  const latin = Buffer.from([0x23, 0xe9, 0x0a]);
  writeFileSync(join(dir, "latin"), latin);
  error = "";
  try { atomicEdit({ path: join(dir, "latin"), transform: (text) => `${text}x` }); } catch (e) { error = (e as Error).message; }
  check("a file that is not UTF-8 is refused, not damaged", error.includes("is not valid UTF-8") && readFileSync(join(dir, "latin")).equals(latin), error);

  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "pkg/package.json"), '{"name":"@omicsos/cct"}');
  check("a script beside our package.json is ours", isOwnedFile(join(dir, "pkg/hook.sh"), ["hook.sh"]));
  check("a script in a folder named cct is ours, even if it is gone", ownedScript('bash "/gone/cct-old/hook.sh"') !== undefined
    && ownedScript("/gone/lib/node_modules/@omicsos/cct/wait.sh --hook") !== undefined);
  check("also behind a path with spaces that nobody quoted", ownedScript("/old dir/cct/hook-codex.sh") !== undefined);
  mkdirSync(join(dir, "cct-dashboard"));
  writeFileSync(join(dir, "cct-dashboard/package.json"), '{"name":"dashboard"}');
  writeFileSync(join(dir, "cct-dashboard/hook.sh"), "");
  check("a living program of somebody else in a folder named cct-* is not ours", !isOwnedFile(join(dir, "cct-dashboard/hook.sh"), ["hook.sh"]));
  check("other scripts are not", ["bash /opt/x/webhook.sh", "bash /opt/x/hook.sh", "/gone/cct/my-hook.sh", "echo /gone/cct/hook.sh", "/opt/run /gone/cct/hook.sh", "hook.sh"]
    .every((command) => ownedScript(command) === undefined));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
finish();
