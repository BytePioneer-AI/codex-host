// IntersectionObserver covers collapsed and offscreen panels, but visibility:hidden
// preserves their geometry. Watch class/style only on the actual panel ancestors.
export function observeComposerVisibility(changed: (composer: Element, visible: boolean) => void) {
  if (typeof IntersectionObserver !== "function") return null;
  const intersecting = new Set<Element>();
  const dirty = new Set<Element>();
  const paths = new Map<Element, Element[]>();
  let frame: number | null = null;
  const cssVisible = (composer: Element): boolean =>
    typeof composer.checkVisibility === "function"
      ? composer.checkVisibility({ visibilityProperty: true })
      : getComputedStyle(composer).visibility === "visible";
  const geometry = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!paths.has(target)) continue;
      if (isIntersecting) intersecting.add(target);
      else intersecting.delete(target);
      changed(target, isIntersecting && cssVisible(target));
    }
  });
  const invalidateStyle = (records: MutationRecord[]): void => {
    for (const composer of intersecting) {
      if (records.some(({ target }) => target === composer || target.contains(composer))) {
        dirty.add(composer);
      }
    }
    if (!dirty.size || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      // Read all affected panels before resuming any of their controls.
      const visibility = [...dirty].map((composer) => [composer, cssVisible(composer)] as const);
      dirty.clear();
      for (const [composer, visible] of visibility)
        if (intersecting.has(composer)) changed(composer, visible);
    });
  };
  const styles = new MutationObserver(invalidateStyle);
  const watchStyles = (): void => {
    invalidateStyle(styles.takeRecords());
    styles.disconnect();
    const nodes = new Set([...paths.values()].flat());
    for (const node of nodes)
      styles.observe(node, { attributes: true, attributeFilter: ["class", "style"] });
  };
  const track = (composer: Element): void => {
    const next: Element[] = [];
    for (let node: Element | null = composer; node; node = node.parentElement) next.push(node);
    const previous = paths.get(composer);
    if (previous?.length === next.length && previous.every((node, index) => node === next[index]))
      return;
    paths.set(composer, next);
    watchStyles();
    if (!previous) geometry.observe(composer);
    else if (intersecting.has(composer)) changed(composer, cssVisible(composer));
  };
  return {
    track,
    cssVisible,
    remove(composer: Element) {
      paths.delete(composer);
      intersecting.delete(composer);
      dirty.delete(composer);
      geometry.unobserve(composer);
      watchStyles();
    },
    dispose() {
      if (frame !== null) cancelAnimationFrame(frame);
      paths.clear();
      dirty.clear();
      intersecting.clear();
      geometry.disconnect();
      styles.disconnect();
    },
  };
}
