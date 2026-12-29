// The programs of the tarball at work, compiled and with plain node: a session of os and one of Claude talk through the packed broker.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO, until } from "../harness/env.ts";
import { os } from "../harness/os-host.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { scratch } from "./copy.ts";

const work = scratch("packed"), copy = join(work, "copy");
try {
  // Packing writes dist/, so it runs in a copy: another test may pack this checkout at the same time.
  mkdirSync(copy);
  const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  for (const name of ["package.json", "scripts", ...manifest.files]) if (!name.startsWith("dist")) cpSync(join(REPO, name), join(copy, name), { recursive: true });
  symlinkSync(realpathSync(join(REPO, "node_modules")), join(copy, "node_modules"));
  execFileSync("npm", ["pack", "--pack-destination", work], { cwd: copy, stdio: "pipe", env: { PATH: process.env.PATH, HOME: work, npm_config_cache: join(work, "cache") } });
  execFileSync("tar", ["-xzf", join(work, readdirSync(work).find((name) => name.endsWith(".tgz"))!), "-C", work]);
  const root = join(work, "package"), dist = join(root, "dist");
  check("the package holds the extension of os with all that it imports, and no old prototype", ["os-extension.ts", "os-mcp-extension.ts", "shared/os-inbox-renderer.ts", "shared/os-footer.ts",
    "shared/os-adapter-config.ts", "shared/os-cct-send-renderer.ts", "shared/message-text.ts", "shared/message-rules.ts", "shared/unread-flag.ts"].every((name) => existsSync(join(root, name)))
    && !["os-inbox-extension.ts", "shared/compact.ts"].some((name) => existsSync(join(root, name))));

  // os gives its extensions this package. Nothing else is there that a compiled program could load by mistake.
  mkdirSync(join(root, "node_modules"));
  symlinkSync(realpathSync(join(REPO, "node_modules/@earendil-works")), join(root, "node_modules/@earendil-works"));
  const box = await sandbox({ broker: dist, server: dist });
  await box.startBroker();
  const a = await box.agent("claude-1"), b = await os(box, "os-1");
  check("the packed servers have the tools of their programs", a.tools.length === 3 && b.agent.tools.length === 2);
  await surface.send(a, b.agent.id, "tok-1-end");
  await until("a run of os", () => b.settledRuns === 1);
  check("the packed extension gives os the message", b.requests[0].text.includes("tok-1-end"));
  await surface.send(b.agent, a.id, "tok-2-end");
  check("and Claude reads the answer", (await surface.check(a)).tokens.join() === "2");
  await box.close();
} finally { rmSync(work, { recursive: true, force: true }); }
finish();
