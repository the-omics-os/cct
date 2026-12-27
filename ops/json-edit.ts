// Edits of JSON configuration files that keep what they do not change.
import { isDeepStrictEqual } from "node:util";
import { Fail, type Edit } from "./files.ts";

function parse(path: string, text: string): Record<string, any> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error: any) {
    throw new Fail(`Failed to parse ${path}: ${error.message}. Fix the file manually before running install/uninstall.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Fail(`Expected a JSON object in ${path}; nothing changed.`);
  }
  // A large integer would silently become another number when the file is written again.
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (/^-?\d+$/.test(token) && token !== "-0" && String(Number(token)) !== token) {
      throw new Fail(`${path} holds the number ${token}, which cannot be written back exactly; nothing changed.`);
    }
  }
  return value as Record<string, any>;
}

/** The object in a JSON file, {} if there is none. */
export function readJson(path: string, text: string | null): Record<string, any> {
  return text?.trim() ? parse(path, text) : {};
}

/** `mutate` changes the object in place. An object that stays equal leaves the file byte for byte. */
export function jsonEdit(path: string, mutate: (value: Record<string, any>) => void, mode?: number): Edit {
  return {
    path,
    mode,
    transform(text) {
      const value = readJson(path, text), next = structuredClone(value);
      mutate(next);
      if (isDeepStrictEqual(value, next)) return text;
      const indent = text?.trim() ? (text.trim().includes("\n") ? /\n([ \t]+)/.exec(text)?.[1] ?? "" : "") : "  ";
      const written = JSON.stringify(next, null, indent) + (!text || text.endsWith("\n") ? "\n" : "");
      return text?.includes("\r\n") ? written.replaceAll("\n", "\r\n") : written;
    },
  };
}
