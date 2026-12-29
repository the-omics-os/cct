// config.json: the `cct config` command and the questions other commands ask about it.
import { lookup } from "node:dns/promises";
import { mkdirSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { brokerAddress, CCT_DIR, CONFIG_PATH, readConfig, type Config } from "../shared/constants.ts";
import { atomicEdit, Fail } from "./files.ts";
import { jsonEdit } from "./json-edit.ts";

/** The first characters tell two tokens apart, but of a short one they would be half of it. */
export const mask = (token: string) => `${token.length < 16 ? "" : token.slice(0, 4)}...`;

export function editConfig(mutate: (config: Record<string, any>) => void): void {
  mkdirSync(CCT_DIR, { recursive: true, mode: 0o700 });
  atomicEdit(jsonEdit(CONFIG_PATH, mutate, 0o600));
}

/** The token that a broker started on this machine demands, "" if it demands none. */
export function demandedToken(env: NodeJS.ProcessEnv = process.env, config: Config = readConfig()): string {
  if (env.CCT_TOKEN) return env.CCT_TOKEN;
  if (config.lan_token && (config.host || env.CCT_HOST)) return config.lan_token;
  // `broker` without `remote` or the environment: does the stored address name another machine?
  return config.token && !brokerAddress({ CCT_PORT: env.CCT_PORT }, config).remote ? config.token : "";
}

const PRIVATE = new BlockList();
for (const [net, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16], ["100.64.0.0", 10]] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/** A warning if the token would cross a public network unencrypted. */
export async function plainHttpWarning(url: string, token: string): Promise<string | undefined> {
  if (!token || !url.startsWith("http:") || !URL.canParse(url)) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost") return;
  let addresses: string[] = [];
  try {
    addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  } catch {}
  if (addresses.length && addresses.every((a) => PRIVATE.check(a, isIP(a) === 6 ? "ipv6" : "ipv4"))) return;
  return "The token crosses the network unencrypted. Use an https proxy or a private network.";
}

const TOKEN_KEYS = ["token", "lan_token"];
const SETTABLE = ["broker", "token", "remote", "strict"];
const USAGE = "Usage: cct config [show] | set <broker|token|remote> <value> | set strict on|off | rm <key>";

function show(): void {
  const config = readConfig() as Record<string, unknown>;
  const { remote } = brokerAddress();
  console.log(`Mode: ${remote ? "remote" : config.host || process.env.CCT_HOST ? "lan" : "local"}`);
  if (!Object.keys(config).length) console.log("No config set. Use: cct config set <key> <value>");
  for (const [key, value] of Object.entries(config)) {
    console.log(`  ${key} = ${TOKEN_KEYS.includes(key) ? mask(String(value)) : value}`);
  }
  for (const name of ["CCT_BROKER", "CCT_TOKEN", "CCT_HOST", "CCT_PORT"]) {
    const value = process.env[name];
    if (value) console.log(`  environment ${name} = ${name === "CCT_TOKEN" ? mask(value) : value} (wins)`);
  }
}

export async function configCommand(args: readonly string[]): Promise<void> {
  const [action, key, value] = args;
  if (!action || action === "show") return show();
  if (action === "set") {
    if (!key || !value) throw new Fail(USAGE);
    if (!SETTABLE.includes(key)) throw new Fail(`Unknown config key: ${key}. Valid: ${SETTABLE.join(", ")}`);
    let stored: string | boolean = value;
    if (key === "strict") {
      if (value !== "on" && value !== "off") throw new Fail("Usage: cct config set strict on|off");
      stored = value === "on";
    } else if (key === "remote") {
      if (value !== "true" && value !== "false") throw new Fail("Usage: cct config set remote true|false");
      stored = value === "true";
    } else if (/\s/.test(value)) {
      throw new Fail(`A ${key} has no spaces.`);
    } else if (key === "broker" && !URL.canParse(brokerAddress({}, { broker: value }).url)) {
      throw new Fail(`Not a broker address: ${value}`);
    }
    editConfig((config) => { config[key] = stored; });
    console.log(`Set ${key} = ${key === "token" ? mask(value) : value}`);
    if (key === "strict") console.log("Apply with: cct restart");
    const config = readConfig();
    const address = brokerAddress({}, config);
    if (key === "token" && !address.remote) {
      console.log("A broker on this machine now demands this token. An older broker would refuse running sessions.");
    }
    const warning = (key === "token" || key === "broker") && (await plainHttpWarning(address.url, config.token ?? ""));
    if (warning) console.log(warning);
    return;
  }
  if (action === "rm" || action === "unset") {
    if (!key) throw new Fail("Usage: cct config rm <key>");
    const present = Object.hasOwn(readConfig(), key);
    editConfig((config) => { delete config[key]; });
    console.log(present ? `Removed ${key}` : `${key} is not set`);
    return;
  }
  throw new Fail(USAGE);
}
