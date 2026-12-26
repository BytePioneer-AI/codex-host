import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { StateDot, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import { githubStarApi } from "./api.ts";
import css from "./SidebarStarCard.module.css";

const REPOSITORY_SLUG = "BytePioneer-AI/codex-host";
const REPOSITORY_URL = "https://github.com/BytePioneer-AI/codex-host";
const REQUEST_TIMEOUT_MS = 12_000;
const RECHECK_INTERVAL_MS = 120_000;
const VISIBILITY_RECHECK_MIN_GAP_MS = 30_000;
const THANKS_DISPLAY_MS = 2500;
const EXIT_TRANSITION_MS = 220;

const BURST_PARTICLES = Array.from({ length: 10 }, (_, index) => ({
  angle: `${String(index * 36 + (index % 2 ? 10 : -6))}deg`,
  radius: `${String(index % 2 ? 15 : 21)}px`,
  size: `${String(index % 3 === 0 ? 7 : index % 3 === 1 ? 4 : 5)}px`,
  star: index % 3 === 0,
  amber: index % 2 === 1,
  delay: `${String((index % 4) * 18)}ms`,
}));

export interface SidebarStarCardFace {
  readonly connection: Pick<ConnectionHandle, "state">;
}

type CardPhase = "idle" | "starring" | "starred";

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 767px), (pointer: coarse)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 767px), (pointer: coarse)");
    const sync = () => setCompact(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  return compact;
}

export function SidebarStarCard({
  wide,
  t,
  connection,
}: PropsRuntime<"sidebar.footer.action"> & PropsLocale<"codexhostImport"> & SidebarStarCardFace) {
  const compact = useIsCompactViewport();
  const mobileShell =
    typeof window !== "undefined" &&
    (window.__codexhostMobileHostSwitcher != null || window.__codexhostAndroidHostSwitcher != null);
  const [visible, setVisible] = useState(false);
  const [documentVisible, setDocumentVisible] = useState<boolean>(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  );
  const [leaving, setLeaving] = useState(false);
  const [ghAvailable, setGhAvailable] = useState(false);
  const [phase, setPhase] = useState<CardPhase>("idle");
  const [celebrate, setCelebrate] = useState(false);
  const stoppedRef = useRef(false);
  const inFlightRef = useRef(false);
  const shownReportedRef = useRef(false);
  const lastCheckAtRef = useRef(0);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    const clearTimers = () => {
      for (const timer of timersRef.current) window.clearTimeout(timer);
      timersRef.current = [];
    };
    return clearTimers;
  }, []);

  useEffect(() => {
    if (mobileShell) return;
    let active = true;
    let controller: AbortController | null = null;

    const checkPrompt = (minGapMs: number) => {
      if (
        !active ||
        stoppedRef.current ||
        inFlightRef.current ||
        connection.state.getSnapshot() !== "connected"
      ) {
        return;
      }
      const now = Date.now();
      if (minGapMs > 0 && now - lastCheckAtRef.current < minGapMs) return;
      lastCheckAtRef.current = now;
      inFlightRef.current = true;
      controller?.abort();
      controller = new AbortController();
      void githubStarApi
        .getPromptState(
          AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        )
        .then((state) => {
          if (!active) return;
          setGhAvailable(state.ghAvailable);
          if (state.starred) {
            stoppedRef.current = true;
            return;
          }
          if (state.showCard) {
            stoppedRef.current = true;
            setVisible(true);
          }
        })
        .catch(() => {
          // Stay silent when offline or when an older Host does not expose the prompt RPC.
        })
        .finally(() => {
          inFlightRef.current = false;
        });
    };

    const onConnectionChange = () => {
      if (document.visibilityState === "visible") {
        checkPrompt(0);
      }
    };
    const onVisibilityChange = () => {
      const isForeground = document.visibilityState === "visible";
      setDocumentVisible(isForeground);
      if (isForeground) {
        checkPrompt(VISIBILITY_RECHECK_MIN_GAP_MS);
      }
    };

    const unsubscribe = connection.state.subscribe(onConnectionChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        checkPrompt(RECHECK_INTERVAL_MS);
      }
    }, RECHECK_INTERVAL_MS);
    if (document.visibilityState === "visible") {
      checkPrompt(0);
    }

    return () => {
      active = false;
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(interval);
      controller?.abort();
    };
  }, [connection, mobileShell]);

  const rendered = wide && !compact && visible && !mobileShell;

  useEffect(() => {
    if (!rendered || !documentVisible || shownReportedRef.current) return;
    shownReportedRef.current = true;
    void githubStarApi
      .sendPromptAction("shown", AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .catch(() => undefined);
  }, [rendered, documentVisible]);

  if (!rendered) {
    return null;
  }

  const scheduleHide = (delayMs: number) => {
    const startExit = window.setTimeout(() => {
      setLeaving(true);
      const unmount = window.setTimeout(() => {
        setVisible(false);
        setLeaving(false);
      }, EXIT_TRANSITION_MS);
      timersRef.current.push(unmount);
    }, delayMs);
    timersRef.current.push(startExit);
  };

  const openRepositoryInBrowser = () => {
    stoppedRef.current = true;
    window.open(REPOSITORY_URL, "_blank", "noopener,noreferrer");
    scheduleHide(0);
    void githubStarApi
      .sendPromptAction("opened", AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .catch(() => undefined);
  };

  const handleDismiss = () => {
    if (phase === "starring") return;
    stoppedRef.current = true;
    scheduleHide(0);
    void githubStarApi
      .sendPromptAction("dismiss", AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .catch(() => undefined);
  };

  const handleStar = () => {
    if (phase !== "idle") return;
    if (!ghAvailable) {
      openRepositoryInBrowser();
      return;
    }
    setPhase("starring");
    setCelebrate(false);
    void githubStarApi
      .starRepository(AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .then((result) => {
        if (result.ghAvailable && result.starred) {
          setPhase("starred");
          setCelebrate(true);
          void githubStarApi
            .sendPromptAction("starred", AbortSignal.timeout(REQUEST_TIMEOUT_MS))
            .catch(() => undefined);
          scheduleHide(THANKS_DISPLAY_MS);
          return;
        }
        setGhAvailable(false);
        setPhase("idle");
        openRepositoryInBrowser();
      })
      .catch(() => {
        setGhAvailable(false);
        setPhase("idle");
        openRepositoryInBrowser();
      });
  };

  const done = phase === "starred";
  const busy = phase === "starring";
  const buttonLabel = busy
    ? t("githubStar.starring")
    : done
      ? t("githubStar.starred")
      : t("githubStar.star");
  const tooltipLabel = ghAvailable ? t("githubStar.tipGh") : t("githubStar.tipBrowser");

  return (
    <div
      role="group"
      aria-label={t("githubStar.cardLabel")}
      className={css.card}
      data-starred={done ? "true" : undefined}
      data-busy={busy ? "true" : undefined}
      data-leaving={leaving ? "true" : undefined}
    >
      <div className={css.glow} aria-hidden="true" />
      <div className={css.inner}>
        <div className={css.header}>
          <span className={css.repo}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49 0-.24-.01-.87-.01-1.71-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.85.09-.66.35-1.12.63-1.38-2.22-.26-4.56-1.14-4.56-5.08 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.31.1-2.73 0 0 .84-.28 2.75 1.05a9.35 9.35 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.42.2 2.47.1 2.73.64.72 1.03 1.64 1.03 2.76 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.26 10.26 0 0 0 22 12.26C22 6.58 17.52 2 12 2z" />
            </svg>
            <span className={css.repoName}>{REPOSITORY_SLUG}</span>
          </span>
        </div>

        <p className={css.copy}>{done ? t("githubStar.cardThanks") : t("githubStar.cardBody")}</p>

        <Tooltip disabled={phase !== "idle"} label={tooltipLabel}>
          <button
            type="button"
            className={css.starButton}
            onClick={handleStar}
            disabled={busy || done}
            aria-busy={busy ? "true" : undefined}
            data-starred={done ? "true" : undefined}
          >
            <span className={css.starAnchor} aria-hidden="true">
              {busy ? (
                <span className={css.spinner}>
                  <StateDot state="ongoing" size={13} inheritColor />
                </span>
              ) : (
                <>
                  <span className={css.starGlyph} data-celebrate={celebrate ? "true" : undefined}>
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill={done ? "currentColor" : "none"}
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.11-6.46-4.7-4.58 6.49-.94L12 2.6z" />
                    </svg>
                  </span>
                  {celebrate ? (
                    <span className={css.burst}>
                      <span className={css.ring} />
                      {BURST_PARTICLES.map((particle, index) => (
                        <i
                          key={index}
                          data-star={particle.star ? "true" : undefined}
                          data-amber={particle.amber ? "true" : undefined}
                          style={
                            {
                              "--a": particle.angle,
                              "--r": particle.radius,
                              "--s": particle.size,
                              "--d": particle.delay,
                            } as CSSProperties
                          }
                        />
                      ))}
                    </span>
                  ) : null}
                </>
              )}
            </span>
            <span>{buttonLabel}</span>
            {!ghAvailable && phase === "idle" ? (
              <svg
                className={css.externalArrow}
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M5 11 11 5" />
                <path d="M6 5h5v5" />
              </svg>
            ) : null}
          </button>
        </Tooltip>
      </div>

      {!done ? (
        <Tooltip label={t("githubStar.close")}>
          <button
            type="button"
            className={css.closeButton}
            aria-label={t("githubStar.close")}
            onClick={handleDismiss}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </Tooltip>
      ) : null}
    </div>
  );
}
