interface OctaneObserver {
  notify(): void;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Only the direct store listeners belong to this reader. Derived dependents are not React observers. */
export function octaneObserversOf(handle: { subs?: unknown }): OctaneObserver[] {
  const observers: OctaneObserver[] = [];
  const seen = new Set<unknown>();
  let link: unknown = handle.subs;
  while (record(link) && !seen.has(link) && observers.length < 128) {
    seen.add(link);
    const sub = link.sub;
    if (record(sub) && sub.node === handle && typeof sub.notify === "function") {
      observers.push(sub as unknown as OctaneObserver);
    }
    link = link.nextSub;
  }
  return link == null ? observers : [];
}
