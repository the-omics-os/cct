// Display-only CCT send cards, extracted from the reviewed adapter renderer.
// pi-tui is supplied by the host loader; its dev dependency is only for tests.
import { Text, type Component } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";

type Send = { to: string; message: string; reply_to?: number };
type Theme = {
  fg(color: "text", text: string): string;
  bg(color: "customMessageBg", text: string): string;
};
type Context = { args?: unknown; state?: Record<string, unknown>; isPartial?: boolean; isError?: boolean };
type Renderer = (...args: any[]) => any;
type RenderableTool = { name?: unknown; renderCall?: Renderer; renderResult?: Renderer };
const empty: Component = { render: () => [], invalidate() {} };

function sendArgs(args: any): Send | undefined {
  if (args?.action !== "send" || typeof args.message !== "string" || !args.message.trim()) return undefined;
  const { to = "", message, reply_to } = args, reply = Number.isSafeInteger(reply_to);
  // Without a destination the message goes to the sender of the one that it answers.
  if (typeof to !== "string" || !to.trim() && !reply) return undefined;
  return { to, message, ...(reply ? { reply_to } : {}) };
}

function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/\t/g, "   ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

function card(send: Send, status: string, theme: Theme, extra = ""): Text {
  const text = terminalText(`CCT → ${send.to.trim() ? send.to : `reply to #${send.reply_to}`}\n${send.message}\n${status}${extra ? `\n${extra}` : ""}`);
  // Explicit foreground + matching background on every wrapped/padded line,
  // just like the incoming card. Never truncate the user's outgoing body.
  return new Text(theme.fg("text", text), 0, 0, line => theme.bg("customMessageBg", line));
}

function jsonish(value: unknown): string {
  try { return JSON.stringify(value, null, 2) ?? String(value); }
  catch { return "[unserializable result]"; }
}

// The answer of a server since 0.3.0: one sentence that names the message and who gets it, then at most what the sender should know.
const SENT = /^(Your CCT ID changed [^\n]*\n)?Sent #[1-9]\d* to [^\n]+?\.(?= (?:Idle members (?:read it|are started)|Offline: |No wake-up is ready for |The broker is older: )|$)([^\n]*)$/;

/** What follows the exact confirmation of the server, null without one. */
function confirmed(send: Send, text: string): string | null {
  const sent = SENT.exec(text);
  if (sent) return ((sent[1] ?? "") + sent[2].trim()).trim();
  const expected = confirmation(send, text), suffix = expected && text.startsWith(expected) ? text.slice(expected.length) : null;
  return suffix === "" || suffix?.startsWith("\n\n⚠️ WARNING:") ? suffix.trim() : null;
}

/** Servers before 0.3.0. */
function confirmation(send: Send, text: string): string {
  if (!send.to.startsWith("@")) return `DM sent to "${send.to}".`;
  const target = send.to.slice(1), slash = target.indexOf("/");
  if (slash >= 0) return `Sent directed message in pool "${target.slice(0, slash)}" to "${target.slice(slash + 1)}".`;
  const prefix = `Sent to pool "${target}" (`;
  const match = text.startsWith(prefix) ? /^(\d+) recipients, (\d+) live\)\./.exec(text.slice(prefix.length)) : null;
  if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])) ||
      Number(match[2]) > Number(match[1])) return "";
  return prefix + match[0];
}

function resultCard(send: Send, result: any, theme: Theme, context?: Context): Text {
  const content: any[] = Array.isArray(result?.content) ? result.content : [];
  const textBlocks = content.filter(block => block?.type === "text" && typeof block.text === "string");
  const text = textBlocks.map(block => block.text).join("\n");
  const error = result?.details?.error;
  const failed = context?.isError === true || result?.isError === true || Boolean(error) ||
    /^(?:Error:|Failed to send:)/.test(text);
  // Only the pinned adapter's direct CCT result, with the server's exact
  // confirmation (and optional notes about the recipients), proves a send. It never
  // proves receipt/reading, and a proxy/script/unknown mode is not direct.
  const direct = result?.details?.server === "cct" && result?.details?.tool === "cct" && result?.details?.mode === undefined;
  const extra = confirmed(send, text);
  if (!failed && direct && content.length === 1 && textBlocks.length === 1 && extra !== null) return card(send, "✓ Sent", theme, extra);
  const output = Array.isArray(result?.content) ? content.map(block => {
    if (block?.type === "text" && typeof block.text === "string") return block.text;
    if (block?.type === "image") return `[image: ${block.mimeType}]`;
    return jsonish(block);
  }).join("\n") : jsonish(result?.content);
  return card(send, failed ? "✗ Send failed" : "Send status unknown", theme,
    [output || "(empty result)", error ? `Error: ${typeof error === "string" ? error : jsonish(error)}` : ""].filter(Boolean).join("\n"));
}

// Non-CCT tools pass through by exact identity. Only these two display fields
// change for CCT; executor/schema/prompt/preparation/renderShell stay intact.
export function decorateCctTool<T extends RenderableTool>(tool: T): T {
  if (tool.name !== "cct") return tool;
  return {
    ...tool,
    renderCall(args: unknown, theme: Theme, context?: Context) {
      const send = sendArgs(args);
      // Namespaced row-local state supports old hosts without context.args;
      // current/history args always take precedence over this display cache.
      if (context?.state) context.state._cctSend = send ? { action: "send", ...send } : undefined;
      if (!send) return tool.renderCall?.call(tool, args, theme, context);
      return context?.isPartial === false ? empty : card(send, "Sending…", theme);
    },
    renderResult(result: unknown, options: { isPartial?: boolean }, theme: Theme, context?: Context) {
      const send = sendArgs(context?.args !== undefined ? context.args : context?.state?._cctSend);
      if (!send) return tool.renderResult?.call(tool, result, options, theme, context);
      // The call slot owns pending display, the result slot owns the single
      // final card even for expanded/error/history rows.
      return options.isPartial ? empty : resultCard(send, result, theme, context);
    },
  };
}
