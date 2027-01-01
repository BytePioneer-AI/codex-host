/**
 * Web Push notifications (VAPID) for phones and desktops.
 *
 * Home-screen PWAs on iOS 16.4+ and every Android/desktop browser accept standard Web Push, so
 * the Web UI can notify when a Turn finishes or an agent waits for an approval or an answer
 * without a native app. Keys and subscriptions live in the server data directory.
 */

import { getProxyForUrl } from "proxy-from-env";
import webpush from "web-push";

import type { DataDir } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
  userAgent?: string;
  muteChildSessions?: boolean;
  /** Credential that created this subscription; absent when authentication was disabled. */
  owner?: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Stable per-event identifier for cross-transport deduplication. */
  eventId?: string;
  /** Stable computer identity that emitted this notification. */
  hostId?: string;
  /** Display name of the computer that emitted this notification. */
  hostName?: string;
  /** Groups and replaces notifications for one Session. */
  tag?: string;
  /** Optional explicit APNs collapse identifier overriding `tag` when delivering alerts. */
  collapseId?: string;
  /** Document-relative URL opened on click. */
  url?: string;
  sessionId?: string;
  roomId?: string;
  kind: "turn" | "approval" | "question" | "error" | "test";
}

export interface PushNotifierOptions {
  hostId?: () => string;
  hostName?: () => string;
}

const KEYS_FILE = "push-keys.json";
const SUBSCRIPTIONS_FILE = "push-subscriptions.json";

export class PushNotifier {
  private readonly keys: { publicKey: string; privateKey: string };
  private subscriptions: StoredSubscription[];
  private readonly hostIdProvider: (() => string) | undefined;
  private readonly hostNameProvider: (() => string) | undefined;

  constructor(
    private readonly data: DataDir,
    subject = "https://github.com/BytePioneer-AI/codex-host",
    options: PushNotifierOptions = {},
  ) {
    this.hostIdProvider = options.hostId;
    this.hostNameProvider = options.hostName;
    const stored = data.readJson<{ publicKey?: string; privateKey?: string }>(KEYS_FILE, {});
    if (stored.publicKey === undefined || stored.privateKey === undefined) {
      this.keys = webpush.generateVAPIDKeys();
      data.writeJson(KEYS_FILE, this.keys);
    } else {
      this.keys = { publicKey: stored.publicKey, privateKey: stored.privateKey };
    }
    webpush.setVapidDetails(subject, this.keys.publicKey, this.keys.privateKey);
    this.subscriptions = data.readJson<StoredSubscription[]>(SUBSCRIPTIONS_FILE, []);
  }

  get subscriptionCount(): number {
    return this.subscriptions.length;
  }

  get hasMutedChildSessions(): boolean {
    return this.subscriptions.some((entry) => entry.muteChildSessions);
  }

  private save(): void {
    this.data.writeJson(SUBSCRIPTIONS_FILE, this.subscriptions);
  }

  /** Discard subscriptions that no longer belong to a valid credential. */
  retainOwners(isValid: (owner: string) => boolean): void {
    const kept = this.subscriptions.filter(
      (entry) => entry.owner !== undefined && isValid(entry.owner),
    );
    if (kept.length === this.subscriptions.length) return;
    this.subscriptions = kept;
    this.save();
  }

  /** Remove every subscription a revoked credential created. */
  dropOwner(owner: string): void {
    const kept = this.subscriptions.filter((entry) => entry.owner !== owner);
    if (kept.length === this.subscriptions.length) return;
    this.subscriptions = kept;
    this.save();
  }

  register(rpc: RpcRegistry): void {
    rpc.register("codexhost/pushConfig", (args, context) => ({
      publicKey: this.keys.publicKey,
      subscriptions: this.subscriptions.length,
      muteChildSessions: this.subscriptions.some(
        (entry) =>
          entry.endpoint === args.endpoint &&
          entry.owner === context.auth?.credential &&
          entry.muteChildSessions,
      ),
    }));
    rpc.register("codexhost/pushSubscribe", (args, context) => {
      const subscription = (args.subscription ??
        (args.request as { subscription?: unknown } | undefined)?.subscription) as
        Partial<StoredSubscription> | undefined;
      if (
        typeof subscription?.endpoint !== "string" ||
        typeof subscription.keys?.p256dh !== "string" ||
        typeof subscription.keys.auth !== "string"
      ) {
        throw new RpcError(
          "push/invalid-subscription",
          "A PushSubscription with endpoint and keys is required",
          {},
        );
      }
      // A browser may refresh the subscription while no page is open.
      const previous = this.subscriptions.find(
        (entry) =>
          entry.endpoint === args.previousEndpoint && entry.owner === context.auth?.credential,
      );
      const current = this.subscriptions.find((entry) => entry.endpoint === subscription.endpoint);
      const muteChildSessions =
        typeof args.muteChildSessions === "boolean"
          ? args.muteChildSessions
          : (current ?? previous)?.muteChildSessions === true;
      const next = this.subscriptions.filter((entry) => entry !== current && entry !== previous);
      next.push({
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
        createdAt: Date.now(),
        muteChildSessions,
        ...(typeof args.userAgent === "string" ? { userAgent: args.userAgent.slice(0, 200) } : {}),
        ...(context.auth === undefined ? {} : { owner: context.auth.credential }),
      });
      this.data.writeJson(SUBSCRIPTIONS_FILE, next);
      this.subscriptions = next;
      return { subscribed: true, subscriptions: next.length };
    });
    rpc.register("codexhost/pushUnsubscribe", (args) => {
      const endpoint = String(args.endpoint ?? "");
      this.subscriptions = this.subscriptions.filter((entry) => entry.endpoint !== endpoint);
      this.save();
      return { subscribed: false, subscriptions: this.subscriptions.length };
    });
    rpc.register("codexhost/pushTest", async (args, context) => {
      const endpoint = args.endpoint;
      if (typeof endpoint !== "string" || endpoint.trim().length === 0)
        throw new RpcError(
          "push/invalid-subscription",
          "A PushSubscription endpoint is required",
          {},
        );
      const subscription = this.subscriptions.find((entry) => entry.endpoint === endpoint);
      if (!subscription || (context.auth && subscription.owner !== context.auth.credential))
        return { sent: 0 };
      const hostId = this.hostIdProvider?.().trim() || undefined;
      const hostName = this.hostNameProvider?.().trim() || undefined;
      const sent = await this.notify(
        {
          kind: "test",
          title: "通知测试",
          body: "这台设备可以正常接收通知。",
          tag: "codexhost-test",
          ...(hostId === undefined
            ? {}
            : { hostId, url: `./?hostId=${encodeURIComponent(hostId)}` }),
          ...(hostName === undefined ? {} : { hostName }),
        },
        { endpoint },
      );
      return { sent };
    });
  }

  /** Deliver one message to eligible subscriptions; drops subscriptions the push service rejects as gone. */
  async notify(
    message: PushMessage,
    { endpoint, childSession }: { endpoint?: string; childSession?: boolean } = {},
  ): Promise<number> {
    const subscriptions =
      endpoint === undefined
        ? this.subscriptions
        : this.subscriptions.filter((entry) => entry.endpoint === endpoint);
    if (subscriptions.length === 0) return 0;
    const payload = JSON.stringify(message);
    let sent = 0;
    const gone = new Set<StoredSubscription>();
    await Promise.all(
      subscriptions.map(async (subscription) => {
        if (childSession && subscription.muteChildSessions) return;
        try {
          // web-push's explicit proxy works even before Node's HTTPS environment-proxy support.
          const proxy =
            process.env.NODE_USE_ENV_PROXY === "1" ? getProxyForUrl(subscription.endpoint) : "";
          await webpush.sendNotification(subscription, payload, {
            TTL: 3600,
            urgency: message.kind === "turn" ? "normal" : "high",
            timeout: 10_000,
            ...(proxy ? { proxy } : {}),
          });
          sent += 1;
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) gone.add(subscription);
          else
            console.error(
              "[push] delivery failed",
              status ?? "",
              error instanceof Error ? error.message : error,
            );
        }
      }),
    );
    if (gone.size > 0) {
      // Re-registering an endpoint creates a new record while delivery may still be pending.
      const kept = this.subscriptions.filter((entry) => !gone.has(entry));
      if (kept.length !== this.subscriptions.length) {
        this.subscriptions = kept;
        this.save();
      }
    }
    return sent;
  }
}
