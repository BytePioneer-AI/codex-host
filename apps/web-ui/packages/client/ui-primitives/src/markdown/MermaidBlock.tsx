/** Settled Mermaid fences with a passive diagram and the original copyable source. */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { renderMermaid } from "./mermaid.ts";
import type { MermaidImage } from "./mermaid.ts";
import css from "./MermaidBlock.module.css";

export interface MermaidLabels {
  readonly diagram: string;
  readonly source: string;
  readonly failed: string;
}

const defaultLabels: MermaidLabels = {
  diagram: "Mermaid diagram",
  source: "View source",
  failed: "Unable to display diagram. Source is shown below.",
};

export function MermaidBlock({
  code,
  labels = defaultLabels,
  children,
}: {
  readonly code: string;
  readonly labels?: MermaidLabels | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const [dark, setDark] = useState(
    () => typeof document !== "undefined" && document.body.hasAttribute("data-ds-dark-theme"),
  );
  const [result, setResult] = useState<{
    code: string;
    dark: boolean;
    image?: MermaidImage;
  }>();

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setDark(document.body.hasAttribute("data-ds-dark-theme"));
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    // Match Mermaid's text budget before importing the renderer or building its DOM.
    if (code.length > 50_000) {
      setResult({ code, dark });
      return;
    }
    void renderMermaid(code, dark).then(
      (image) => {
        if (active) setResult({ code, dark, image });
      },
      () => {
        if (active) setResult({ code, dark });
      },
    );
    return () => {
      active = false;
    };
  }, [code, dark]);

  const current = result?.code === code && result.dark === dark ? result : undefined;
  if (current?.image === undefined) {
    return (
      <>
        {current !== undefined && (
          <div className={css.error} role="status">
            {labels.failed}
          </div>
        )}
        {children}
      </>
    );
  }
  const { image } = current;
  return (
    <div className={css.block} data-mermaid-block>
      <div className={css.title}>Mermaid</div>
      <div className={css.viewport} tabIndex={0} role="region" aria-label={labels.diagram}>
        <img
          className={css.image}
          src={image.src}
          alt={labels.diagram}
          width={image.width}
          height={image.height}
          onError={() => setResult({ code, dark })}
        />
      </div>
      <details className={css.source}>
        <summary>{labels.source}</summary>
        {children}
      </details>
    </div>
  );
}
