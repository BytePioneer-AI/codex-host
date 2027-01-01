/** Bind the shared image viewer to the Web document tab and its retained zoom state. */
import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import type { PropsLocale, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import { pathPartsOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { hostFileOf } from "../rpc.ts";
import { DEFAULT_ZOOM, type ZoomInjected, type ZoomStore } from "../zoom/store.ts";
import {
  DocumentImagePreview,
  imageMediaType,
  type ZoomPreference,
} from "./DocumentImagePreview.tsx";
import type {} from "./locales.ts";
import css from "./ImageBody.module.css";

export { imageMediaType };

/** Standard document props plus the image renderer's dictionary. */
export type ImageBodyProps = DocumentPreviewProps &
  PropsLocale<"sidebarImage"> &
  PropsStore<ZoomStore> &
  ZoomInjected;

/** Present complete image bytes with the owning tab's preference and locale. */
export function ImageBody(props: ImageBodyProps): ReactNode {
  const { content, resourceAddress, t } = props;
  const { tab } = props.useTabInfo();
  const preference = props.useStore((state) => {
    const savedContentId = state.contentIds[tab.id];
    if (savedContentId !== undefined && savedContentId !== tab.contentId) return DEFAULT_ZOOM;
    return state.byTab[tab.id] ?? DEFAULT_ZOOM;
  });
  const path = useMemo(() => hostFileOf(resourceAddress).path, [resourceAddress]);
  const mediaType = imageMediaType(path);
  const setPreference = useCallback(
    (value: ZoomPreference): void => {
      props.actions.zoom(tab.id, value, tab.contentId);
    },
    [props.actions, tab.contentId, tab.id],
  );

  useEffect(() => {
    props.retainTab(tab.id, tab.signal);
  }, [props.retainTab, tab.id, tab.signal]);

  if (content.kind !== "bytes" || mediaType === undefined) {
    return (
      <p className={css.status} role="alert">
        {t("unsupported")}
      </p>
    );
  }
  return (
    <DocumentImagePreview
      data={content.data}
      mediaType={mediaType}
      preference={preference}
      onPreference={setPreference}
      labels={{
        alt: t("preview", { name: pathPartsOf(path).name }),
        loading: t("loading"),
        failed: t("failed"),
        controls: t("zoomControls"),
        menu: t("zoomMenu"),
        out: t("zoomOut"),
        into: t("zoomIn"),
        fitWidth: t("zoomFitWidth"),
        value: (percent) => t("zoomValue", { percent }),
      }}
      signal={tab.signal}
      scrollportRef={props.scrollportRef}
    />
  );
}
