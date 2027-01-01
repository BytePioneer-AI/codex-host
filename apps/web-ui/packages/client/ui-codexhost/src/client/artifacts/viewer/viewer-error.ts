/** Concise, sanitized user-facing formatting for Artifact load failures across viewer surfaces. */
import { ARTIFACT_ERROR_CODES } from "@codexhost/shared-contracts/artifacts";
import { ArtifactsApiError } from "../artifacts-api.ts";
import type { ArtifactsTranslate } from "../locales.ts";

export interface ArtifactLoadFailure {
  readonly title: string;
  readonly detail?: string | undefined;
}

const MAX_ERROR_DETAIL_CHARS = 180;

const NETWORK_ERROR_PATTERN =
  /failed to fetch|load failed|networkerror|network request failed|fetch failed|err_network|err_internet_disconnected/iu;

const TIMEOUT_ERROR_PATTERN = /timed?\s*out|timeout|deadline exceeded/iu;

export function sanitizeArtifactErrorDetail(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/<[^>]+>/gu, " ")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= MAX_ERROR_DETAIL_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_DETAIL_CHARS - 1).trimEnd()}…`;
}

function defaultDetailCopy(
  key:
    | "error.accessDenied"
    | "error.hostUnavailable"
    | "error.invalidResponse"
    | "error.networkFailed"
    | "error.timeout"
    | "error.tooLarge",
  t?: ArtifactsTranslate,
): string {
  if (t !== undefined) return t(key);
  switch (key) {
    case "error.accessDenied":
      return "Access denied or session expired.";
    case "error.hostUnavailable":
      return "Remote host is offline or unavailable.";
    case "error.invalidResponse":
      return "Received an invalid response from the server.";
    case "error.networkFailed":
      return "Network connection interrupted.";
    case "error.timeout":
      return "Request timed out.";
    case "error.tooLarge":
      return "Artifact file exceeds the preview size limit.";
  }
}

export function formatArtifactLoadError(
  error: unknown,
  t?: ArtifactsTranslate,
  fallbackTitleKey: "error.loadFailed" | "web.loadFailed" = "error.loadFailed",
): ArtifactLoadFailure {
  const fallbackTitle =
    t !== undefined
      ? t(fallbackTitleKey)
      : fallbackTitleKey === "web.loadFailed"
        ? "Unable to load web artifact."
        : "Unable to load artifact.";

  if (error instanceof ArtifactsApiError) {
    const cleanMessage = sanitizeArtifactErrorDetail(error.message);

    if (error.code === ARTIFACT_ERROR_CODES.NOT_FOUND) {
      const title = t !== undefined ? t("error.notFound") : "Artifact not found.";
      const detail =
        cleanMessage !== undefined &&
        cleanMessage !== title &&
        !/^artifact not found(?::\s*[^\s]+)?\.?$/iu.test(cleanMessage)
          ? cleanMessage
          : undefined;
      return detail !== undefined ? { title, detail } : { title };
    }

    if (error.code === "remote/host-unavailable" || error.code === "remote/host-invalid") {
      return { title: fallbackTitle, detail: defaultDetailCopy("error.hostUnavailable", t) };
    }

    if (error.code === "gateway/access-denied") {
      return { title: fallbackTitle, detail: defaultDetailCopy("error.accessDenied", t) };
    }

    if (error.code === "gateway/invalid-response") {
      return { title: fallbackTitle, detail: defaultDetailCopy("error.invalidResponse", t) };
    }

    if (error.code === ARTIFACT_ERROR_CODES.TOO_LARGE) {
      return {
        title: fallbackTitle,
        detail: cleanMessage ?? defaultDetailCopy("error.tooLarge", t),
      };
    }

    if (error.code === "gateway/http" || error.code === "gateway/http-error") {
      const isTimeout =
        cleanMessage !== undefined &&
        (/\bHTTP\s*(?:408|504)\b/iu.test(cleanMessage) || TIMEOUT_ERROR_PATTERN.test(cleanMessage));
      if (isTimeout) {
        const timeoutText = defaultDetailCopy("error.timeout", t);
        return {
          title: fallbackTitle,
          detail:
            cleanMessage !== undefined && !cleanMessage.includes(timeoutText)
              ? `${timeoutText} (${cleanMessage})`
              : timeoutText,
        };
      }
      if (cleanMessage !== undefined && cleanMessage !== fallbackTitle) {
        return { title: fallbackTitle, detail: cleanMessage };
      }
    }

    if (cleanMessage !== undefined && cleanMessage !== fallbackTitle) {
      return { title: fallbackTitle, detail: cleanMessage };
    }
    const cleanCode = sanitizeArtifactErrorDetail(error.code);
    return cleanCode !== undefined
      ? { title: fallbackTitle, detail: cleanCode }
      : { title: fallbackTitle };
  }

  if (error instanceof Error) {
    const cleanMessage = sanitizeArtifactErrorDetail(error.message);
    if (
      error.name === "TimeoutError" ||
      (cleanMessage !== undefined && TIMEOUT_ERROR_PATTERN.test(cleanMessage))
    ) {
      return { title: fallbackTitle, detail: defaultDetailCopy("error.timeout", t) };
    }
    if (cleanMessage !== undefined && NETWORK_ERROR_PATTERN.test(cleanMessage)) {
      return { title: fallbackTitle, detail: defaultDetailCopy("error.networkFailed", t) };
    }
    if (cleanMessage !== undefined && cleanMessage !== fallbackTitle) {
      return { title: fallbackTitle, detail: cleanMessage };
    }
  }

  return { title: fallbackTitle };
}
