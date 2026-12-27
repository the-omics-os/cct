// What the session server has to know about an agent program. There is one adapter for each of them in this folder; everything
// else, in session/, is the same for all.
import type { BrokerClient } from "../shared/client.ts";
import type { UnreadCountResponse, WaitItem } from "../shared/types.ts";

export const RUNTIMES = ["claude", "codex", "os", "grok"] as const;
export type RuntimeName = (typeof RUNTIMES)[number];

/** A conversation. `id` is empty if the program gives none: the session then gets a random key that ends with this process. */
export interface Chat {
  id: string;
  /** The same conversation goes on under this ID (/clear). */
  cleared: boolean;
}

/** Can this session be started, now or at the end of its turn? `0`: it should be, but cannot yet. `-`: it must not be. */
export type Wake = "1" | "0" | "-";

/** The agent program, which starts this server and which it ends with. */
export interface HostProcess {
  pid: number;
  /** For the broker; see pidStart() in session/host.ts. */
  pidStart: string;
  /** Start time in ms. A file that is named by the PID and older belongs to an earlier process. */
  startedAt: number;
  /** Its terminal, as ps names it. */
  tty: string;
}

/** What the agent has not been given yet. */
export interface InboxState {
  /** Chat messages, the newest 100, oldest first. */
  items: WaitItem[];
  unread: UnreadCountResponse;
  /** Unread notices. They never refuse a tool call and never start an agent. */
  notices: number;
  /** Open pools of this peer. */
  pools: number;
  /** Highest ID in `items`, 0 if there is none. */
  blockId: number;
  /** Highest ID of a message that may start this agent, 0 if there is none. */
  wakeId: number;
}

/** For adapters that call the broker themselves. */
export interface Link {
  client: BrokerClient;
  /** null: not registered. */
  peer: { id: string; name: string; secret: string } | null;
  /** The conversation that this peer stands for. A tool call can have told the adapter of a newer one. */
  chat: string;
  /** IDs that were handed to the agent and are not confirmed yet; `exclude_ids` of /message/inbox. */
  handed: number[];
}

export interface Runtime {
  readonly name: RuntimeName;
  readonly host: HostProcess;
  /** One program can hold several chats, so the broker must not get its PID: an old one would give all of them one identity. */
  readonly sharedHost?: true;
  /** Folder of the project, if this process was started in another one. */
  readonly cwd?: string;
  /** Beginning of the default name of a peer. */
  readonly namePrefix: string;
  /** Something hides the unread flag of 0.2.x after 30 s even if it says 0, so it is renewed all the time. */
  readonly renewsFlag?: true;
  readonly tools: "three" | "two";
  /** Fixed at process start: a change would cost every session its prompt cache. */
  readonly instructions: string;

  /** The conversation as known now, null as long as it is not known. Asked at the start, every 5 s and before each tool call. */
  chat(): Chat | null;
  /** Session key for the broker. */
  sessionKey(chat: string): string;
  /** First part of the names in sessions/; `chat` is "" as long as it is not known. null: hooks could not find such a file, so none is written. */
  fileKey(chat: string): string | null;
  /** The chat is only guessed. */
  guess?(chat: string): boolean;
  /** Name in pidmaps/, for hooks and commands of 0.2.x, and a third field for its line. */
  pidmapFile(chat: string): string | null;
  pidmapExtra?(chat: string): string;

  wake(): Wake;
  /** The same for people: `ready`, `on hold ...`, `not ready, <reason>` or `off, <reason>`. */
  wakeText(): string;

  /** Name and version of the program, from `initialize`. */
  onClient?(info: { name: string; version: string }): void;
  /** `_meta` of a tool call. A subagent must not empty the inbox of its main agent. */
  onCall?(meta: Record<string, unknown>, tool: string): "main" | "subagent";
  /** After each answer of the broker and every 5 s, one call after another. Must return soon, so a doorbell rings in the background. */
  onState?(state: InboxState, link: Link): void | Promise<void>;
  /** The session went on to another chat and the files of this one are gone. */
  left?(chat: string): void;
  /** A line for the end of the next check result. `wasOld`: the last connection of this peer came from a version before 0.3.0. */
  checkNote?(wasOld: boolean): string | undefined;
  /** Before the peer says goodbye to the broker. */
  onStop?(link: Link): Promise<void>;
}
