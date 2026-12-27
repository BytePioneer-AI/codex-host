/** Short-lived, cookie-bound handles for Host-read images shown by interactive HTML previews. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  PREVIEW_IMAGE_COOKIE_NAME,
  PREVIEW_IMAGE_COOKIE_PATH,
  PREVIEW_IMAGE_ID_PATTERN,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_IMAGE_MAX_GLOBAL_BYTES,
  PREVIEW_IMAGE_MAX_HANDLES,
  PREVIEW_IMAGE_MAX_PREVIEW_BYTES,
  PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL,
  PREVIEW_IMAGE_MEDIA_TYPES,
  PREVIEW_IMAGE_TOO_MANY_PREVIEWS_CODE,
} from "@codexhost/shared-contracts";
import { inspectImageHeader } from "./web-images.ts";

const PREVIEW_IMAGE_TTL_MS = 12 * 60 * 60 * 1000;
const PREVIEW_IMAGE_CLEANUP_MS = 10 * 60 * 1000;
const ACTIVATION_TICKET_TTL_MS = 60 * 1000;
const ACTIVATION_TICKET_MAX_COUNT = 1024;
const ACTIVATION_TICKET_MAX_PER_CREDENTIAL = 128;

export interface PreviewImageTicketLimits {
  readonly maxTotal?: number;
  readonly maxPerCredential?: number;
}

export class PreviewImageError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PreviewImageError";
  }
}

interface PreviewHandle {
  readonly mediaType: string;
  readonly bytes: Buffer;
}

interface ActivationTicket {
  readonly credential: string;
  readonly previewId: string;
  readonly token: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
}

interface PendingSessionTicket {
  readonly key: string;
  readonly ticket: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
}

interface PreviewSession {
  readonly previewId: string;
  readonly credential: string;
  tokenHash: Buffer;
  readonly handles: Map<string, PreviewHandle>;
  totalBytes: number;
  lastAccessAt: number;
  pendingTicket?: PendingSessionTicket | undefined;
}

export interface PreviewImageReadResult {
  readonly status: "ok" | "unauthorized" | "not-found";
  readonly mediaType?: string;
  readonly bytes?: Buffer;
}

function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function hashesEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function validateSvg(bytes: Buffer): void {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PreviewImageError(400, "preview-image/invalid", "SVG is not valid UTF-8");
  }
  if (/<!DOCTYPE|<!ENTITY|<script\b/iu.test(text)) {
    throw new PreviewImageError(400, "preview-image/invalid", "SVG contains forbidden markup");
  }
  const body = text
    .replace(/^\uFEFF/u, "")
    .trimStart()
    .replace(/^<\?xml[\s\S]*?\?>\s*/u, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)*/u, "");
  if (!/^<svg(?:\s|>)/iu.test(body)) {
    throw new PreviewImageError(400, "preview-image/invalid", "SVG root element is missing");
  }
  const startTagEnd = body.indexOf(">");
  const startTag = startTagEnd === -1 ? body : body.slice(0, startTagEnd + 1);
  if (!/xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/iu.test(startTag)) {
    throw new PreviewImageError(400, "preview-image/invalid", "SVG namespace is missing");
  }
}

function validatePreviewImage(mediaType: string, bytes: Buffer): void {
  if (!(PREVIEW_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
    throw new PreviewImageError(415, "preview-image/unsupported-type", "Unsupported image type");
  }
  if (bytes.length === 0) {
    throw new PreviewImageError(400, "preview-image/invalid", "Image is empty");
  }
  if (bytes.length > PREVIEW_IMAGE_MAX_BYTES) {
    throw new PreviewImageError(413, "preview-image/too-large", "Image exceeds its byte limit");
  }
  if (mediaType === "image/svg+xml") {
    validateSvg(bytes);
    return;
  }
  try {
    inspectImageHeader(bytes, mediaType);
  } catch {
    throw new PreviewImageError(400, "preview-image/invalid", "Image bytes are invalid");
  }
}

/** In-memory preview image handles; bytes leave the Host only to a bound preview cookie. */
export class PreviewImages {
  private readonly cookieScope = randomBytes(16).toString("hex");
  private readonly previews = new Map<string, PreviewSession>();
  /** Canonical token per credential until logout or revocation, shared by all preview tickets. */
  private readonly credentialTokens = new Map<string, { token: string; hash: Buffer }>();
  /** Outstanding one-time activation tickets keyed by ticket hash (never the raw ticket). */
  private readonly tickets = new Map<string, ActivationTicket>();
  private totalBytes = 0;
  private readonly maxTickets: number;
  private readonly maxTicketsPerCredential: number;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxGlobalBytes = PREVIEW_IMAGE_MAX_GLOBAL_BYTES,
    ticketLimits: PreviewImageTicketLimits = {},
  ) {
    this.maxTickets = ticketLimits.maxTotal ?? ACTIVATION_TICKET_MAX_COUNT;
    this.maxTicketsPerCredential =
      ticketLimits.maxPerCredential ?? ACTIVATION_TICKET_MAX_PER_CREDENTIAL;
    this.cleanupTimer = setInterval(() => this.cleanup(this.now()), PREVIEW_IMAGE_CLEANUP_MS);
    this.cleanupTimer.unref();
  }

  private cookieName(credential: string): string {
    const suffix = createHash("sha256")
      .update(this.cookieScope)
      .update("\0")
      .update(credential)
      .digest("hex")
      .slice(0, 24);
    return `${PREVIEW_IMAGE_COOKIE_NAME}_${suffix}`;
  }

  previewCookieName(previewId: string): string | undefined {
    const session = this.previews.get(previewId);
    return session === undefined ? undefined : this.cookieName(session.credential);
  }

  private cookie(credential: string, token: string, maxAgeSeconds = 24 * 60 * 60): string {
    return `${this.cookieName(credential)}=${token}; Path=${PREVIEW_IMAGE_COOKIE_PATH}; HttpOnly; SameSite=None; Secure; Max-Age=${String(maxAgeSeconds)}; Partitioned`;
  }

  close(): void {
    clearInterval(this.cleanupTimer);
    this.previews.clear();
    this.credentialTokens.clear();
    this.tickets.clear();
    this.totalBytes = 0;
  }

  register(input: {
    readonly previewId: string;
    readonly credential: string;
    readonly mediaType: string;
    readonly bytes: Buffer;
  }): { readonly id: string; readonly ticket: string; readonly tokenKey: string } {
    if (!PREVIEW_IMAGE_ID_PATTERN.test(input.previewId)) {
      throw new PreviewImageError(400, "preview-image/invalid", "Invalid preview identifier");
    }
    validatePreviewImage(input.mediaType, input.bytes);
    const now = this.now();
    this.cleanup(now);
    const existing = this.previews.get(input.previewId);
    if (existing !== undefined && existing.credential !== input.credential) {
      throw new PreviewImageError(409, "preview-image/conflict", "Preview identifier is in use");
    }

    let canonical = this.credentialTokens.get(input.credential);
    if (canonical === undefined) {
      const token = randomBytes(32).toString("base64url");
      canonical = { token, hash: tokenHash(token) };
    }

    // Reuse the session's still-unredeemed ticket: cookie-reusing registrations do not redeem, and
    // keeping at most one outstanding ticket per session prevents image volume from filling the pool.
    const pending = existing?.pendingTicket;
    const livePending =
      pending !== undefined &&
      now < pending.expiresAt &&
      hashesEqual(pending.tokenHash, canonical.hash) &&
      this.tickets.has(pending.key)
        ? pending
        : undefined;
    if (livePending === undefined) {
      // Check new-ticket capacity before mutating handles or sessions so failure is atomic.
      this.assertTicketCapacity(input.credential);
    }

    let session: PreviewSession;
    let id: string;
    if (existing !== undefined) {
      session = existing;
      id = this.addHandle(session, input.mediaType, input.bytes, now);
      session.tokenHash = canonical.hash;
    } else {
      let owned = 0;
      for (const item of this.previews.values()) {
        if (item.credential === input.credential) {
          owned += 1;
        }
      }
      if (owned >= PREVIEW_IMAGE_MAX_PREVIEWS_PER_CREDENTIAL) {
        throw new PreviewImageError(
          429,
          PREVIEW_IMAGE_TOO_MANY_PREVIEWS_CODE,
          "Too many open interactive image previews",
        );
      }
      session = {
        previewId: input.previewId,
        credential: input.credential,
        tokenHash: canonical.hash,
        handles: new Map(),
        totalBytes: 0,
        lastAccessAt: now,
      };
      // Add the first handle before publishing the session so a failed allocation leaves no state.
      id = this.addHandle(session, input.mediaType, input.bytes, now);
      this.previews.set(input.previewId, session);
    }
    session.pendingTicket =
      livePending ??
      this.issueTicket({
        credential: input.credential,
        previewId: input.previewId,
        canonical,
        now,
      });
    this.credentialTokens.set(input.credential, canonical);
    return { id, ticket: session.pendingTicket.ticket, tokenKey: canonical.hash.toString("hex") };
  }

  /**
   * Redeem a one-time ticket from inside an opaque sandbox. Single consumption and session/token
   * binding ensure a ticket cannot outlive its preview, release, logout or credential token.
   */
  activate(ticket: string): { readonly cookie: string } {
    const now = this.now();
    this.cleanup(now);
    if (!PREVIEW_IMAGE_ID_PATTERN.test(ticket)) {
      throw new PreviewImageError(401, "preview-image/invalid-ticket", "Invalid activation ticket");
    }
    const key = tokenHash(ticket).toString("hex");
    const entry = this.tickets.get(key);
    if (entry === undefined || now >= entry.expiresAt) {
      this.tickets.delete(key);
      throw new PreviewImageError(401, "preview-image/invalid-ticket", "Invalid activation ticket");
    }
    const session = this.previews.get(entry.previewId);
    if (
      session === undefined ||
      session.credential !== entry.credential ||
      !hashesEqual(session.tokenHash, entry.tokenHash)
    ) {
      this.tickets.delete(key);
      throw new PreviewImageError(401, "preview-image/invalid-ticket", "Invalid activation ticket");
    }
    this.tickets.delete(key);
    if (session.pendingTicket?.key === key) {
      session.pendingTicket = undefined;
    }
    return { cookie: this.cookie(entry.credential, entry.token) };
  }

  private assertTicketCapacity(credential: string): void {
    let owned = 0;
    for (const entry of this.tickets.values()) {
      if (entry.credential === credential) {
        owned += 1;
      }
    }
    if (this.tickets.size >= this.maxTickets || owned >= this.maxTicketsPerCredential) {
      throw new PreviewImageError(
        429,
        "preview-image/too-many-tickets",
        "Too many pending activation tickets",
      );
    }
  }

  private issueTicket(input: {
    readonly credential: string;
    readonly previewId: string;
    readonly canonical: { readonly token: string; readonly hash: Buffer };
    readonly now: number;
  }): PendingSessionTicket {
    let ticket = randomBytes(32).toString("base64url");
    let key = tokenHash(ticket).toString("hex");
    while (this.tickets.has(key)) {
      ticket = randomBytes(32).toString("base64url");
      key = tokenHash(ticket).toString("hex");
    }
    this.tickets.set(key, {
      credential: input.credential,
      previewId: input.previewId,
      token: input.canonical.token,
      tokenHash: input.canonical.hash,
      expiresAt: input.now + ACTIVATION_TICKET_TTL_MS,
    });
    return {
      key,
      ticket,
      tokenHash: input.canonical.hash,
      expiresAt: input.now + ACTIVATION_TICKET_TTL_MS,
    };
  }

  release(previewId: string, credential: string): void {
    if (!PREVIEW_IMAGE_ID_PATTERN.test(previewId)) {
      throw new PreviewImageError(400, "preview-image/invalid", "Invalid preview identifier");
    }
    this.cleanup(this.now());
    const session = this.previews.get(previewId);
    if (session === undefined) {
      return;
    }
    if (session.credential !== credential) {
      throw new PreviewImageError(404, "preview-image/not-found", "Preview not found");
    }
    this.deletePreview(previewId);
  }

  read(
    previewId: string,
    handleId: string,
    cookieToken: string | undefined,
  ): PreviewImageReadResult {
    if (!PREVIEW_IMAGE_ID_PATTERN.test(previewId) || !PREVIEW_IMAGE_ID_PATTERN.test(handleId)) {
      return { status: "unauthorized" };
    }
    const now = this.now();
    this.cleanup(now);
    const session = this.previews.get(previewId);
    if (session === undefined || cookieToken === undefined) {
      return { status: "unauthorized" };
    }
    if (!hashesEqual(tokenHash(cookieToken), session.tokenHash)) {
      return { status: "unauthorized" };
    }
    const handle = session.handles.get(handleId);
    if (handle === undefined) {
      return { status: "not-found" };
    }
    session.lastAccessAt = now;
    return { status: "ok", mediaType: handle.mediaType, bytes: handle.bytes };
  }

  /** Logout callback: revoke every preview of the credential and clear the shared browser cookie. */
  readonly revoke = (credential: string): string[] => {
    this.deleteCredential(credential);
    return [this.cookie(credential, "", 0)];
  };

  deleteCredential(credential: string): void {
    this.cleanup(this.now());
    for (const [previewId, session] of this.previews) {
      if (session.credential === credential) {
        this.deletePreview(previewId);
      }
    }
    for (const [key, entry] of this.tickets) {
      if (entry.credential === credential) {
        this.tickets.delete(key);
      }
    }
    this.credentialTokens.delete(credential);
  }

  private addHandle(
    session: PreviewSession,
    mediaType: string,
    bytes: Buffer,
    now: number,
  ): string {
    if (
      session.handles.size >= PREVIEW_IMAGE_MAX_HANDLES ||
      session.totalBytes + bytes.length > PREVIEW_IMAGE_MAX_PREVIEW_BYTES
    ) {
      throw new PreviewImageError(413, "preview-image/too-large", "Preview image limit reached");
    }
    while (this.totalBytes + bytes.length > this.maxGlobalBytes) {
      if (!this.evictOldest(session.previewId)) {
        break;
      }
    }
    if (this.totalBytes + bytes.length > this.maxGlobalBytes) {
      throw new PreviewImageError(
        413,
        "preview-image/too-large",
        "Preview image memory limit reached",
      );
    }
    let id = randomBytes(24).toString("base64url");
    while (session.handles.has(id)) {
      id = randomBytes(24).toString("base64url");
    }
    session.handles.set(id, { mediaType, bytes });
    session.totalBytes += bytes.length;
    session.lastAccessAt = now;
    this.totalBytes += bytes.length;
    return id;
  }

  private cleanup(now: number): void {
    for (const [previewId, session] of this.previews) {
      if (now - session.lastAccessAt >= PREVIEW_IMAGE_TTL_MS) {
        this.deletePreview(previewId);
      }
    }
    for (const [key, entry] of this.tickets) {
      if (now >= entry.expiresAt) {
        this.tickets.delete(key);
      }
    }
  }

  private evictOldest(excludePreviewId: string): boolean {
    let oldest: PreviewSession | undefined;
    for (const session of this.previews.values()) {
      if (session.previewId === excludePreviewId) {
        continue;
      }
      if (oldest === undefined || session.lastAccessAt < oldest.lastAccessAt) {
        oldest = session;
      }
    }
    if (oldest === undefined) {
      return false;
    }
    this.deletePreview(oldest.previewId);
    return true;
  }

  private deletePreview(previewId: string): void {
    const session = this.previews.get(previewId);
    if (session === undefined) {
      return;
    }
    this.previews.delete(previewId);
    this.totalBytes -= session.totalBytes;
    for (const [key, entry] of this.tickets) {
      if (entry.previewId === previewId) {
        this.tickets.delete(key);
      }
    }
  }
}
