import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { installArgs, nodeCommand, PKG_ROOT } from "../../shared/paths.ts";
import {
  isKnownOsAdapterEntry, osAdapterConfigPath, readOsAdapterConfig, resolveOsAgentDir, resolveOsExtensionPath,
  verifyOsAdapterEntry, type OsAdapterConfig,
} from "../../shared/os-adapter-config.ts";
import { Fail, isOwnedFile, writeTarget, type Edit } from "../files.ts";
import { jsonEdit } from "../json-edit.ts";
import { jsonAt, reportForeign, withoutCopies, type Change, type Context, type Notes } from "./common.ts";

export const OS_EXTENSION = join(PKG_ROOT, "os-extension.ts");
export const OS_WRAPPER = join(PKG_ROOT, "os-mcp-extension.ts");

/** An extension of this or any other CCT installation. */
function ownExtension(entry: unknown, names: readonly string[]): boolean {
  if (typeof entry !== "string") return false;
  try {
    const path = resolveOsExtensionPath(entry);
    // A link with another name can still lead to our file.
    return isOwnedFile(path, names) || isOwnedFile(realpathSync(path), names);
  } catch {
    return false;
  }
}
const isBody = (entry: unknown) => ownExtension(entry, ["os-extension.ts", "os-inbox-extension.ts"]);
const isWrapper = (entry: unknown) => ownExtension(entry, ["os-mcp-extension.ts"]);

function isOsPackage(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return pkg.name === "@the-omics-os/os" && typeof pkg.bin?.os === "string" && existsSync(resolve(dir, pkg.bin.os));
  } catch {
    return false;
  }
}

export function findOsPackage(): string | undefined {
  const bin = spawnSync("which", ["os"], { encoding: "utf8" });
  if (bin.status !== 0 || !bin.stdout.trim()) return;
  try {
    for (let dir = dirname(realpathSync(bin.stdout.trim())); dirname(dir) !== dir; dir = dirname(dir)) {
      if (isOsPackage(dir)) return dir;
    }
  } catch {}
  // A launcher may live elsewhere and start the globally installed package.
  const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10_000 });
  if (npmRoot.status === 0 && npmRoot.stdout.trim()) {
    const dir = join(npmRoot.stdout.trim(), "@the-omics-os", "os");
    if (isOsPackage(dir)) return dir;
  }
}

/** The folder of pi-mcp-adapter, resolved as the adapter itself does (2.33.0, agent-dir.ts). */
export function adapterDir(): string {
  let piConfig: { name?: unknown; configDir?: unknown } | undefined;
  const packageDir = process.env.PI_PACKAGE_DIR?.trim();
  if (packageDir) {
    try { piConfig = JSON.parse(readFileSync(join(resolve(packageDir), "package.json"), "utf8")).piConfig; } catch {}
  }
  const appName = typeof piConfig?.name === "string" && piConfig.name.trim() ? piConfig.name.trim() : "pi";
  const configDir = typeof piConfig?.configDir === "string" && piConfig.configDir.trim() ? piConfig.configDir.trim() : ".pi";
  const configured = process.env[`${appName.toUpperCase()}_CODING_AGENT_DIR`]?.trim();
  if (!configured) return resolve(join(homedir(), configDir, "agent"));
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return resolve(homedir(), configured.slice(2));
  return resolve(configured);
}

function assertWritePaths(paths: string[]): void {
  // homedir() follows a synthetic HOME; userInfo() still names the real one.
  const protectedRoots = [...new Set([homedir(), userInfo().homedir])].map((home) => join(home, ".pi"));
  for (const path of paths) {
    const canonical = writeTarget(path);
    for (const root of protectedRoots) {
      if ([root, writeTarget(root)].some((dir) =>
        [resolve(path), canonical].some((candidate) => candidate === dir || candidate.startsWith(dir + sep)))) {
        throw new Fail(`Refusing os configuration write: ${path} resolves to ${canonical}, under protected ${root}. Set PI_CODING_AGENT_DIR in the os host environment (Q7), normally to the same directory as OS_CODING_AGENT_DIR or ~/.os/agent. PI_PACKAGE_DIR can select a different adapter env key; check the resolved paths.`);
      }
    }
  }
}

const osPaths = () => ({
  settingsPath: join(resolveOsAgentDir(), "settings.json"), mcpPath: join(adapterDir(), "mcp.json"), statePath: osAdapterConfigPath(),
});

/** Why the configuration of os cannot be written from here: a normal shell lacks the variables that the os launcher sets. */
export function osRefusal(): string | undefined {
  try {
    assertWritePaths(Object.values(osPaths()));
  } catch (error) {
    if (error instanceof Fail) return error.message;
    throw error;
  }
}

/** Does os load an extension of CCT? The answer needs no variable of the launcher. */
export function osUsesCct(): boolean {
  const { extensions } = jsonAt(osPaths().settingsPath);
  return Array.isArray(extensions) && extensions.some((item) => isBody(item) || isWrapper(item));
}

interface Activation {
  extensions: unknown[];
  config?: OsAdapterConfig;
  saved?: OsAdapterConfig;
}

/** What the extension list becomes, or why it cannot be changed safely. */
function activation(settings: Record<string, any>, installing: boolean): Activation {
  try {
    if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) throw new Error("Expected extensions[] in settings.json");
    // lstat also sees a dangling link: a damaged state is never overwritten.
    let saved: OsAdapterConfig | undefined;
    try {
      lstatSync(osAdapterConfigPath());
      saved = readOsAdapterConfig();
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    const extensions: unknown[] = settings.extensions ?? [];
    // Replacing an explicit entry must not leave an auto-discovered original running too.
    const autoDir = join(resolveOsAgentDir(), "extensions");
    if (existsSync(autoDir)) {
      const candidates = [autoDir, ...readdirSync(autoDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && (e.isDirectory() || e.isSymbolicLink() || /\.(ts|js)$/.test(e.name)))
        .map((e) => join(autoDir, e.name))];
      if (candidates.some((e) => isKnownOsAdapterEntry(e) || isWrapper(e))) {
        throw new Error("Known adapter/wrapper activation in global autoextensions is unsupported; use one explicit entry outside extensions/");
      }
    }
    for (const item of Array.isArray(settings.packages) ? settings.packages : [settings.packages]) {
      const source = typeof item === "string" ? item : item?.source;
      if (typeof source === "string" && (isKnownOsAdapterEntry(source) || isWrapper(source))) {
        throw new Error("pi-mcp-adapter/wrapper activation via settings.packages is unsupported; use one explicit global index.ts/directory entry");
      }
    }
    const wrappers: number[] = [];
    const adapters: { index: number; config: OsAdapterConfig }[] = [];
    extensions.forEach((item: any, index) => {
      if (isWrapper(item)) {
        wrappers.push(index);
        return;
      }
      const source = typeof item === "string" ? item : item?.path ?? item?.source;
      if (typeof source === "string" && isWrapper(source)) throw new Error("CCT adapter wrapper requires a string global file entry");
      if (typeof source !== "string" || !isKnownOsAdapterEntry(source)) return;
      if (typeof item !== "string") throw new Error("pi-mcp-adapter requires a string global file/directory entry");
      adapters.push({ index, config: { version: 1, adapterEntry: item, adapterPath: verifyOsAdapterEntry(item) } });
    });
    if (wrappers.length > 1 || adapters.length > 1 || (wrappers.length && adapters.length)) {
      throw new Error("Ambiguous pi-mcp-adapter activation: duplicate wrapper/original entries; enable exactly one");
    }
    if (wrappers.length && !saved) throw new Error("CCT adapter wrapper is present but cct-adapter.json is missing; restore its original entry before retrying");
    if (saved && adapters.length && (saved.adapterEntry !== adapters[0].config.adapterEntry || saved.adapterPath !== adapters[0].config.adapterPath)) {
      throw new Error("Saved CCT adapter state conflicts with the explicit original entry");
    }
    // The state is the only record of the original entry: it goes only when that entry is back.
    if (saved && !wrappers.length && !adapters.length) {
      throw new Error("Saved CCT adapter state has no matching wrapper/original entry; restore the original before retrying");
    }
    const next = [...extensions];
    if (wrappers.length) next[wrappers[0]] = installing ? OS_WRAPPER : saved!.adapterEntry;
    else if (installing && adapters.length) next[adapters[0].index] = OS_WRAPPER;
    // Only our entries are de-duplicated; unfamiliar duplicates survive.
    const others = next.filter((item) => !isBody(item));
    return { extensions: installing ? [OS_EXTENSION, ...others] : others, config: saved ?? adapters[0]?.config, saved };
  } catch (error: any) {
    throw new Fail(`Cannot configure CCT os adapter wrapper: ${error.message}; no os configs changed.`);
  }
}

export function os(context: Context): Change {
  const { settingsPath, mcpPath, statePath } = osPaths();
  console.log(`os settings: ${settingsPath}`);
  console.log(`os adapter config: ${mcpPath}`);
  console.log(`CCT adapter wrapper state: ${statePath}`);
  assertWritePaths([settingsPath, mcpPath, statePath]);
  if (context.install && !findOsPackage()) {
    throw new Fail("Cannot verify an installed @the-omics-os/os package for the os executable; no os configs changed.");
  }
  const found: Notes = [];
  const settings = jsonAt(settingsPath), mcpNow = jsonAt(mcpPath);
  if (mcpNow.mcpServers !== undefined && (!mcpNow.mcpServers || typeof mcpNow.mcpServers !== "object" || Array.isArray(mcpNow.mcpServers))) {
    throw new Fail(`Expected mcpServers object in ${mcpPath}; no os configs changed.`);
  }
  const adapter = activation(settings, context.install);

  const settingsEdit = jsonEdit(settingsPath, (value) => {
    const { extensions } = activation(value, context.install);
    if (context.install || value.extensions !== undefined) value.extensions = extensions;
  }, 0o600);
  const mcpEdit = jsonEdit(mcpPath, (value) => {
    const previous = value.mcpServers?.cct;
    if (!context.install) {
      if (previous) delete value.mcpServers.cct;
      return;
    }
    const env = withoutCopies(previous?.env ?? {}, mcpPath, found);
    value.mcpServers = {
      ...value.mcpServers,
      cct: {
        ...previous,
        command: nodeCommand(),
        args: installArgs("server"),
        env: { ...env, CCT_RUNTIME: "os", CCT_OS_INBOX_BODY: "1" },
        lifecycle: "keep-alive",
        directTools: true,
        toolPrefix: "none",
      },
    };
  }, 0o600);
  if (context.install) reportForeign(mcpNow.mcpServers?.cct, mcpPath, found);

  let edits: Edit[];
  if (context.install) {
    const state = adapter.config && !adapter.saved
      ? [jsonEdit(statePath, (value) => Object.assign(value, adapter.config), 0o600)] : [];
    edits = [...state, mcpEdit, settingsEdit];
  } else {
    edits = [mcpEdit, settingsEdit, ...(adapter.saved ? [{ path: statePath, transform: () => null }] : [])];
  }
  const notes = (): Notes => context.install
    ? [
      ...new Set(found),
      "CCT installed for os (global). Restart os to activate.",
      adapter.config
        ? "CCT outgoing wrapper enabled for the verified pi-mcp-adapter@2.33.0 original; uninstall --os restores its exact entry."
        : "Missing CCT outgoing wrapper capability: no identifiable explicit global pi-mcp-adapter entry. Existing adapter behavior is unchanged.",
      "Requirement: install/enable pi-mcp-adapter separately in os; CCT does not install it.",
      "Requirement: the os host must retain this adapter directory environment; Q7 normally sets PI_CODING_AGENT_DIR=${OS_CODING_AGENT_DIR:-$HOME/.os/agent}.",
    ]
    : ["CCT uninstalled from os (global). Restart os to deactivate."];
  return { edits, notes };
}
