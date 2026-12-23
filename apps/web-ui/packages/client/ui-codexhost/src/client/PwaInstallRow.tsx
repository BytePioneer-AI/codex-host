/** General Settings entry for browser installation and platform-specific help. */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type TransitionEvent,
} from "react";
import {
  Button,
  IconChevronDownOutlineRegular,
  IconDownloadOutlineRegular,
  IconRightUpOutlineRegular,
  SettingsRow,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { PwaInstall } from "@deepseek-ai/dsh-client-web";
import { ANDROID_APK_RELEASES_URL } from "./MobileGuideCard.tsx";
import { isNativeShell } from "./shell-notifications.ts";
import css from "./PwaInstallRow.module.css";

export interface PwaInstallFace {
  installation: PwaInstall;
}

export function isDesktopShell(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __CODEXHOST_DESKTOP_SHELL__?: boolean }).__CODEXHOST_DESKTOP_SHELL__ === true
  );
}

export function PwaInstallRow({
  installation,
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport"> & PwaInstallFace) {
  const state = useSyncExternalStore(installation.store.subscribe, installation.store.getSnapshot);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guidePhase, setGuidePhase] = useState<"closed" | "entering" | "open" | "closing">(
    "closed",
  );
  const guideWrapRef = useRef<HTMLDivElement>(null);
  const prevGuideExpandedRef = useRef(false);
  const guideId = useId();
  const descriptionId = useId();

  const nativePrompt = state === "available" || state === "prompting";
  const guideExpanded = guideOpen && state !== "installed";

  useLayoutEffect(() => {
    const wasOpen = prevGuideExpandedRef.current;
    prevGuideExpandedRef.current = guideExpanded;
    if (guideExpanded === wasOpen) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (guideExpanded) {
      setGuidePhase(reduced ? "open" : "entering");
    } else {
      setGuidePhase(reduced ? "closed" : "closing");
    }
  }, [guideExpanded]);

  useEffect(() => {
    if (guidePhase === "entering") {
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        guideWrapRef.current?.getBoundingClientRect();
        inner = requestAnimationFrame(() => {
          setGuidePhase("open");
        });
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (guidePhase === "closing") {
      const timer = window.setTimeout(() => {
        setGuidePhase("closed");
      }, 240);
      return () => {
        window.clearTimeout(timer);
      };
    }
    return undefined;
  }, [guidePhase]);

  const handleGuideTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      guidePhase === "closing" &&
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows"
    ) {
      setGuidePhase("closed");
    }
  };

  if (isNativeShell()) return null;

  const iosInsecure = installation.guide === "ios" && !installation.secureContext;
  const summaryKey =
    installation.guide === "ios"
      ? iosInsecure
        ? "pwa.summary.iosInsecure"
        : "pwa.summary.ios"
      : installation.guide === "android"
        ? "pwa.summary.android"
        : "pwa.summary.browser";
  const description =
    installation.guide === "insecure" && state !== "installed"
      ? t("pwa.guide.insecure")
      : state === "manual" || state === "available"
        ? t(summaryKey)
        : t(`pwa.${state}`);
  const buttonLabel = nativePrompt
    ? t("pwa.install")
    : t(guideOpen ? "pwa.hideInstructions" : "pwa.instructions");

  const control =
    state !== "installed" ? (
      nativePrompt ? (
        <Button
          variant="tinted"
          className={settingsControlStyles.tintedAction}
          icon={<IconDownloadOutlineRegular size={15} />}
          disabled={state === "prompting"}
          aria-busy={state === "prompting"}
          aria-describedby={description === null ? undefined : descriptionId}
          onClick={() => {
            setGuideOpen(false);
            void installation.install();
          }}
        >
          {buttonLabel}
        </Button>
      ) : (
        <button
          type="button"
          className={settingsControlStyles.trigger}
          aria-describedby={description === null ? undefined : descriptionId}
          aria-expanded={guideOpen}
          aria-controls={guideId}
          onClick={() => {
            setGuideOpen((open) => !open);
          }}
        >
          <span>{buttonLabel}</span>
          <IconChevronDownOutlineRegular
            size={14}
            className={
              guideOpen ? settingsControlStyles.chevronOpen : settingsControlStyles.chevron
            }
          />
        </button>
      )
    ) : undefined;

  const expanded =
    guidePhase !== "closed" ? (
      <div
        ref={guideWrapRef}
        id={guideId}
        className={css.guideWrap}
        data-phase={guidePhase}
        aria-hidden={guidePhase === "closing" || undefined}
        onTransitionEnd={handleGuideTransitionEnd}
      >
        <div className={css.guideInner}>
          <div className={css.guide}>
            {installation.guide === "ios" ? (
              <>
                <ol className={css.steps}>
                  <li>{t("pwa.guide.ios.step1")}</li>
                  <li>{t("pwa.guide.ios.step2")}</li>
                  <li>{t(iosInsecure ? "pwa.guide.ios.step3Insecure" : "pwa.guide.ios.step3")}</li>
                </ol>
                {iosInsecure && <p className={css.guideLead}>{t("pwa.guide.iosInsecureNote")}</p>}
              </>
            ) : installation.guide === "insecure" ? (
              <p className={css.guideLead}>{t("pwa.guide.insecure")}</p>
            ) : (
              <p className={css.guideLead}>{t(`pwa.guide.${installation.guide}`)}</p>
            )}
            {installation.guide === "android" && (
              <p className={css.apkRow}>
                <span>{t("pwa.guide.androidApk")}</span>{" "}
                <a
                  className={css.link}
                  href={ANDROID_APK_RELEASES_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>{t("pwa.guide.androidApkLink")}</span>
                  <IconRightUpOutlineRegular size={12} />
                </a>
              </p>
            )}
            <p className={css.note}>{t("pwa.guide.limitations")}</p>
          </div>
        </div>
      </div>
    ) : undefined;

  return (
    <SettingsRow
      title={t("pwa.title")}
      description={description ?? undefined}
      descriptionId={description === null ? undefined : descriptionId}
      descriptionTone={state === "failed" ? "error" : "default"}
      descriptionRole={description === null ? undefined : state === "failed" ? "alert" : "status"}
      control={control}
      controlClassName={css.controlSlot}
      expanded={expanded}
      expandedFlush
    />
  );
}
