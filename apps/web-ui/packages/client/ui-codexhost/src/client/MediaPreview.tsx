/** Workspace video and audio playback through the authenticated Web gateway. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { DocumentPreviewProps } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { parseFileAddress, pathPartsOf } from "@deepseek-ai/dsh-util-workspace-path";
import type {} from "@deepseek-ai/dsh-api-workspace-files/remote";
import type {} from "./index.ts";
import css from "./MediaPreview.module.css";

const MEDIA_PREVIEWS = [
  {
    kind: "video",
    id: "@deepseek-ai/dsh-client-ui-codexhost/video",
    extensions: ["mp4", "m4v", "mov", "webm", "ogv"],
    title: "video.title",
  },
  {
    kind: "audio",
    id: "@deepseek-ai/dsh-client-ui-codexhost/audio",
    extensions: ["mp3", "wav", "m4a", "ogg", "opus", "flac", "aac"],
    title: "audio.title",
  },
] as const;

interface MediaResource {
  readonly url: string;
  readonly version: string;
}

type MediaReadError = "media.notFound" | "media.readFailed";

interface MediaInjected {
  readonly kind: (typeof MEDIA_PREVIEWS)[number]["kind"];
  readonly source: (
    address: string,
    revision: number,
    signal: AbortSignal,
  ) => Promise<MediaResource | MediaReadError>;
}

type MediaProps = DocumentPreviewProps & PropsLocale<"codexhostImport"> & MediaInjected;

/** Register streaming renderers without imposing the full-file document read limit. */
export function registerMediaPreview(ctx: Context): void {
  ctx.inject(["documentPreviews", "remote.workspaceFiles"], (scope) => {
    const t = scope.locale.bind("codexhostImport");
    for (const definition of MEDIA_PREVIEWS) {
      scope.effect(() =>
        scope.documentPreviews.register({
          id: definition.id,
          extensions: definition.extensions,
          binaryExtensions: definition.extensions,
          priority: "builtin",
          title: () => t(definition.title),
          loading: "renderer",
          wrap: false,
        }),
      );
      scope.effect(() =>
        scope.slots.inject("sidebar.right.tab.document", () =>
          scope.slots.register(
            {
              name: "sidebar.right.tab.document",
              key: definition.id,
              locale: "codexhostImport",
              inject: (): MediaInjected => ({
                kind: definition.kind,
                source: async (address, revision, signal) => {
                  const file = parseFileAddress(address);
                  if (file?.scope !== "session") throw new Error("A Session file is required");
                  const meta = await scope.remote.workspaceFiles.stat(
                    file.sessionId as SessionId,
                    file.path,
                    signal,
                  );
                  if (!meta.ok)
                    return meta.error.code === "workspace-file/not-found"
                      ? "media.notFound"
                      : "media.readFailed";
                  const query = new URLSearchParams({
                    sessionId: file.sessionId,
                    path: file.path,
                    revision: String(revision),
                  });
                  return { url: `/api/workspace-file/media?${query}`, version: meta.value.version };
                },
              }),
            },
            MediaPreview,
          ),
        ),
      );
    }
  });
}

function MediaPreview(props: MediaProps): ReactNode {
  if (props.content.kind !== "renderer") return null;
  return (
    <MediaPlayer
      key={`${props.resourceAddress}:${props.content.revision}`}
      {...props}
      request={props.content}
    />
  );
}

/** Each revision owns its media element; unmounting releases playback and in-flight reads. */
function MediaPlayer({
  kind,
  resourceAddress,
  source,
  request,
  t,
}: MediaProps & {
  readonly request: Extract<DocumentPreviewProps["content"], { kind: "renderer" }>;
}): ReactNode {
  const [media, setMedia] = useState<MediaResource>();
  const [state, setState] = useState<
    "loading" | "ready" | MediaReadError | "audio.failed" | "video.failed"
  >("loading");
  const player = useRef<HTMLMediaElement | null>(null);
  const settled = useRef(request);
  useLayoutEffect(() => {
    settled.current = request;
  }, [request]);
  useEffect(() => {
    const controller = new AbortController();
    void source(resourceAddress, request.revision, controller.signal)
      .catch((): MediaReadError => "media.readFailed")
      .then((value) => {
        if (controller.signal.aborted) return;
        if (typeof value === "string") {
          setState(value);
          settled.current.failed();
          return;
        }
        setMedia(value);
      });
    return () => controller.abort();
  }, [resourceAddress, source, request.revision]);
  useEffect(() => {
    const element = player.current;
    return () => {
      if (element) {
        element.pause();
        element.removeAttribute("src");
        element.load();
      }
    };
  }, [media]);
  const path = parseFileAddress(resourceAddress)?.path ?? "";
  const name = pathPartsOf(path).name;
  const label = kind === "audio" ? t("audio.preview", { name }) : t("video.preview", { name });
  const ready = () => {
    setState("ready");
    if (media) settled.current.loaded(media.version);
  };
  const failed = () => {
    setState(kind === "audio" ? "audio.failed" : "video.failed");
    settled.current.failed();
  };
  return (
    <div
      className={css.preview}
      data-media-preview={kind}
      data-video-preview={kind === "video" ? true : undefined}
      data-audio-preview={kind === "audio" ? true : undefined}
    >
      {state === "loading" && (
        <p className={css.status} role="status">
          {kind === "audio" ? t("audio.loading") : t("video.loading")}
        </p>
      )}
      {state !== "loading" && state !== "ready" ? (
        <div className={css.failure}>
          <p className={css.status} role="alert">
            {t(state)}
          </p>
          <Button variant="outline" size="sm" onClick={request.reload}>
            {t("video.retry")}
          </Button>
        </div>
      ) : (
        media &&
        (kind === "audio" ? (
          <audio
            ref={(element) => {
              player.current = element;
            }}
            className={css.audio}
            src={media.url}
            controls
            preload="metadata"
            aria-label={label}
            onLoadedMetadata={ready}
            onError={failed}
          />
        ) : (
          <video
            ref={(element) => {
              player.current = element;
            }}
            className={css.player}
            src={media.url}
            controls
            playsInline
            preload="metadata"
            aria-label={label}
            onLoadedMetadata={ready}
            onError={failed}
          />
        ))
      )}
    </div>
  );
}
