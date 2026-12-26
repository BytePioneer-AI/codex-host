/** Browser transport for registering local interactive images with the Web server. */
import {
  PREVIEW_IMAGE_ACTIVATE_PATH,
  PREVIEW_IMAGE_INSECURE_CONTEXT_CODE,
  PREVIEW_IMAGE_PATH_PREFIX,
  PREVIEW_IMAGE_RELEASE_PATH,
  PREVIEW_IMAGE_REGISTER_PATH,
  previewImageErrorSchema,
  previewImageRegisterResponseSchema,
  type PreviewImageReleaseRequest,
} from "@codexhost/shared-contracts";
import type { RegisterHtmlImageResult } from "./pack.ts";

export interface HtmlImageRegistrar {
  readonly registerPreviewImage: (
    previewId: string,
    mediaType: string,
    data: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ) => Promise<RegisterHtmlImageResult>;
  readonly releasePreviewImages: (previewId: string) => void;
}

type ProbeImage = (url: string, signal: AbortSignal) => Promise<boolean>;
type ActivateTicket = (
  activateUrl: string,
  ticket: string,
  signal: AbortSignal,
) => Promise<boolean>;

/**
 * Bind the preview-image HTTP calls to the page origin.
 *
 * Partitioned cookies set by a top-level response belong to a different partition than the opaque
 * preview sandbox, so the ticket is redeemed inside a trusted temporary opaque `srcdoc` sandbox.
 * Two checks then fail closed: the sandbox must load the handle, and a non-sandboxed top-level
 * request must receive 401 (proving the browser honored `Partitioned` instead of storing an
 * unpartitioned cookie that cross-site pages could send).
 */
export function createHtmlImageRegistrar(
  baseUri: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  probeImage: ProbeImage = probeImageInSandbox,
  activateTicket: ActivateTicket = activateTicketInSandbox,
): HtmlImageRegistrar {
  const cookieState: { tokenKey?: string } = {};
  const activateUrl = new URL(PREVIEW_IMAGE_ACTIVATE_PATH, baseUri).href;

  const ensureCookie = async (
    tokenKey: string,
    ticket: string,
    imageUrl: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (cookieState.tokenKey === tokenKey && (await probeImage(imageUrl, signal))) {
      return true;
    }
    cookieState.tokenKey = undefined;
    if (!(await activateTicket(activateUrl, ticket, signal))) {
      return false;
    }
    const topLevel = await fetchImpl(imageUrl, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal,
    });
    void topLevel.body?.cancel().catch(() => {});
    if (topLevel.status !== 401) {
      return false;
    }
    if (!(await probeImage(imageUrl, signal))) {
      return false;
    }
    cookieState.tokenKey = tokenKey;
    return true;
  };

  return {
    registerPreviewImage: async (previewId, mediaType, data, signal) => {
      const registerUrl = new URL(PREVIEW_IMAGE_REGISTER_PATH, baseUri);
      registerUrl.searchParams.set("previewId", previewId);
      let response: Response;
      try {
        response = await fetchImpl(registerUrl.href, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "content-type": mediaType },
          body: data,
          signal,
        });
      } catch {
        signal.throwIfAborted();
        return { failure: "unavailable" };
      }
      if (!response.ok) {
        const errorBody = previewImageErrorSchema.safeParse(
          await response.json().catch(() => undefined),
        );
        if (
          response.status === 409 &&
          errorBody.success &&
          errorBody.data.error.code === PREVIEW_IMAGE_INSECURE_CONTEXT_CODE
        ) {
          return { failure: "insecure-context" };
        }
        if (response.status === 400 || response.status === 413 || response.status === 415) {
          return { failure: "image" };
        }
        return { failure: "unavailable" };
      }
      const parsed = previewImageRegisterResponseSchema.safeParse(
        await response.json().catch(() => undefined),
      );
      if (!parsed.success) {
        return { failure: "unavailable" };
      }

      const imageUrl = new URL(
        `${PREVIEW_IMAGE_PATH_PREFIX}${encodeURIComponent(previewId)}/${encodeURIComponent(parsed.data.id)}`,
        baseUri,
      );
      try {
        if (
          !(await ensureCookie(parsed.data.tokenKey, parsed.data.ticket, imageUrl.href, signal))
        ) {
          return { failure: "unavailable" };
        }
      } catch {
        signal.throwIfAborted();
        return { failure: "unavailable" };
      }
      return { url: imageUrl.href };
    },
    releasePreviewImages: (previewId) => {
      const payload: PreviewImageReleaseRequest = { previewId };
      try {
        void fetchImpl(new URL(PREVIEW_IMAGE_RELEASE_PATH, baseUri).href, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }).catch(() => {});
      } catch {
        // Best-effort cleanup; the Host also caps and expires unreleased previews.
      }
    },
  };
}

function scriptLiteral(value: string): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/**
 * Run the one-time ticket POST inside a trusted `sandbox="allow-scripts"` iframe so the browser
 * stores the Partitioned HttpOnly cookie in the opaque sandbox partition used by the preview.
 * A per-attempt random nonce plus event.source check prevents other frames from spoofing completion.
 */
function activateTicketInSandbox(
  activateUrl: string,
  ticket: string,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const nonce = randomNonce();
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.sandbox.add("allow-scripts");
    const html = `<!doctype html><script>
const finish = (ok) => parent.postMessage({ type: 'codexhost-preview-image-activate', nonce: ${scriptLiteral(nonce)}, ok }, '*');
fetch(${scriptLiteral(activateUrl)}, { method: 'POST', mode: 'no-cors', credentials: 'include', cache: 'no-store', body: ${scriptLiteral(ticket)} }).then(() => finish(true), () => finish(false));
</script>`;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      window.removeEventListener("message", message);
      frame.remove();
    };
    const abort = (): void => {
      cleanup();
      reject(signal.reason);
    };
    const message = (event: MessageEvent): void => {
      if (event.source !== frame.contentWindow) {
        return;
      }
      const data = event.data as { type?: unknown; nonce?: unknown; ok?: unknown } | null;
      if (
        data !== null &&
        typeof data === "object" &&
        data.type === "codexhost-preview-image-activate" &&
        data.nonce === nonce &&
        typeof data.ok === "boolean"
      ) {
        cleanup();
        resolve(data.ok);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    window.addEventListener("message", message);
    timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, 10_000);
    frame.srcdoc = html;
    document.body.append(frame);
  });
}

function randomNonce(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function probeImageInSandbox(url: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.sandbox.add("allow-scripts");
    const safeUrl = scriptLiteral(url);
    const html = `<!doctype html><script>
const image = new Image();
image.onload = () => parent.postMessage('preview-image-loaded', '*');
image.onerror = () => parent.postMessage('preview-image-failed', '*');
image.src = ${safeUrl};
</script>`;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      window.removeEventListener("message", message);
      frame.remove();
    };
    const abort = (): void => {
      cleanup();
      reject(signal.reason);
    };
    const message = (event: MessageEvent): void => {
      if (event.source !== frame.contentWindow) {
        return;
      }
      if (event.data === "preview-image-loaded" || event.data === "preview-image-failed") {
        cleanup();
        resolve(event.data === "preview-image-loaded");
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    window.addEventListener("message", message);
    timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, 10_000);
    frame.srcdoc = html;
    document.body.append(frame);
  });
}
