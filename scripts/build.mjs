// Bundles the three programs into dist/, so that an installed CCT starts fast and needs no node_modules.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });

const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["server.ts", "broker.ts", "cli.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  metafile: true,
  // CommonJS dependencies call require(), which an ES module does not have.
  banner: { js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);' },
});

// A source file may carry a shebang for tsx; the bundle has to name node.
for (const file of Object.keys(metafile.outputs)) {
  const path = join(root, file);
  const code = readFileSync(path, "utf8").replace(/^(#!.*\n)+/, "");
  writeFileSync(path, `#!/usr/bin/env node\n${code}`, { mode: 0o755 });
}

const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const found = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (found) packages.add(found[1]);
}
const licences = [...packages].sort().map((path) => {
  // node_modules may be a link, so esbuild can name an input by its real path.
  const folder = join(root, path);
  const { name, version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
  const text = readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
    .map((file) => readFileSync(join(folder, file), "utf8").trim()).join("\n\n");
  return `${name} ${version} (${license})\n\n${text}`.trim();
});
writeFileSync(join(dist, "THIRD-PARTY-LICENSES.txt"), `${licences.join("\n\n---\n\n")}\n`);
