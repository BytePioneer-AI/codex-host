import { z } from "zod";
import { harnessPluginDescriptorSchema } from "./harness-plugins.js";

export const extensionHarnessPresentationSchema = harnessPluginDescriptorSchema.pick({
  id: true,
  name: true,
  icon: true,
  iconStyle: true,
});
export type ExtensionHarnessPresentation = z.infer<typeof extensionHarnessPresentationSchema>;

export const extensionNotificationKindSchema = z.enum([
  "completed",
  "failed",
  "approval",
  "question",
]);

const extensionActivitySessionSchema = z.strictObject({
  threadId: z.string().max(1024),
  title: z.string().max(240),
  project: z.string().max(240),
  harness: z
    .strictObject({ id: z.string().min(1).max(128), name: z.string().min(1).max(128) })
    .optional(),
  state: z.enum(["idle", "running", "waiting", "completed", "failed"]),
  updatedAt: z.number().nonnegative(),
  /** Native subagent identity, present only when the Thread or its spawn source carries it. */
  parentThreadId: z.string().min(1).max(1024).optional(),
  agentNickname: z.string().min(1).max(240).optional(),
  agentRole: z.string().min(1).max(240).optional(),
});

export const extensionActivitySchema = z.strictObject({
  epoch: z.string().max(128),
  revision: z.int().nonnegative(),
  running: z.int().nonnegative(),
  waiting: z.int().nonnegative(),
  sessions: z.array(extensionActivitySessionSchema).max(32).default([]),
  notifications: z
    .array(
      z.strictObject({
        threadId: z.string().max(1024),
        key: z.string().max(4096),
        kind: extensionNotificationKindSchema,
        revision: z.int().nonnegative(),
      }),
    )
    .max(256),
});

export type ExtensionActivitySnapshot = z.infer<typeof extensionActivitySchema>;

/** Stable, redacted metadata for one host-generated notification. Never contains a session
 * title (it may be derived from the first prompt), prompt, reply, command, tool arguments,
 * filesystem paths, or credentials; consumers derive fixed display text from `kind`. */
export const extensionNotificationEventSchema = z.strictObject({
  /** Host event-stream epoch; changes when the host restarts. */
  epoch: z.string().max(128),
  threadId: z.string().max(1024),
  kind: extensionNotificationKindSchema,
  /** Stable deduplication key for the turn or interaction that produced this event. */
  key: z.string().max(4096),
  revision: z.int().nonnegative(),
  timestamp: z.number().nonnegative(),
  roomId: z.string().max(1024).optional(),
  turnId: z.string().max(1024).optional(),
  requestId: z.union([z.string().max(1024), z.int()]).optional(),
});
export type ExtensionNotificationEvent = z.infer<typeof extensionNotificationEventSchema>;

/** Thread ids mapped to their authoritative native read state. Null means the state is
 * unavailable; consumers must not treat it as read. */
export type ExtensionThreadUnreadSnapshot = Readonly<Record<string, boolean | null>>;

export interface ExtensionWindowOptions {
  url: string;
  width: number;
  height: number;
}

export interface ExtensionBackendServices {
  activity: {
    read(): Promise<ExtensionActivitySnapshot>;
    /** Read-only native read-state subscription for local native Threads, including delegated
     * children. Older hosts omit this method. */
    watchUnread?(
      threadIds: readonly string[],
      callback: (snapshot: ExtensionThreadUnreadSnapshot) => void,
    ): () => void;
  };
  notifications: {
    /** Subscribe to host-generated notification events after the host's existing
     * deduplication and filtering. Requires the `notifications:subscribe` manifest
     * permission; older hosts omit `ctx.notifications`. */
    subscribe(listener: (event: ExtensionNotificationEvent) => void): () => void;
  };
  harnesses: { describe(id: string): Promise<ExtensionHarnessPresentation | null> };
  windows: {
    /** True when the standalone CodexHost Desktop Shell executable is available on this Host. */
    readonly available: boolean;
    /** False when the Host display server cannot safely toggle transparent click-through (e.g. Linux Wayland). */
    readonly clickThroughSupported: boolean;
    open(options: ExtensionWindowOptions): Promise<void>;
    close(): Promise<void>;
    /** Show and navigate the standalone CodexHost Desktop Shell window (does not control Codex Desktop). */
    showHost(route?: string): Promise<void>;
  };
}
