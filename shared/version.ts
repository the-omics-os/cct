import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PKG_ROOT } from "./paths.ts";

export const VERSION: string = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf-8")).version;
/** Changes only when a client must behave differently. Brokers of 0.2.x send none. */
export const PROTOCOL = 2;
