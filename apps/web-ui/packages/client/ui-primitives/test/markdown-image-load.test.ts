import { describe, expect, it } from "vitest";
import { freshImageUrl, nextImageLoad, watchImageLoad } from "../src/markdown/image-load.ts";

describe("freshImageUrl", () => {
  it("keeps URLs stable when load is omitted or non-positive", () => {
    const base = "http://localhost:4400/api/file?path=%2Ftmp%2Fshot%201.png";
    expect(freshImageUrl(base)).toBe(base);
    expect(freshImageUrl(base, 0)).toBe(base);
    expect(freshImageUrl(base, -1)).toBe(base);
  });

  it("appends a load tag only for positive retry numbers and preserves data/blob URLs", () => {
    const base = "http://localhost:4400/api/file?path=%2Ftmp%2Fshot%201.png";
    const load = nextImageLoad();
    expect(freshImageUrl(base, load)).toBe(`${base}&load=${load}`);
    expect(freshImageUrl("http://localhost:4400/image.png", load)).toBe(
      `http://localhost:4400/image.png?load=${load}`,
    );
    const relative = "api/ui-cards/assets/a?hostId=host%201#view";
    expect(freshImageUrl(relative, load)).toBe(
      `api/ui-cards/assets/a?hostId=host%201&load=${load}#view`,
    );
    expect(freshImageUrl("data:image/png;base64,AAAA", load)).toBe("data:image/png;base64,AAAA");
    expect(freshImageUrl("blob:http://localhost/123", load)).toBe("blob:http://localhost/123");
  });
});

describe("inline image readiness", () => {
  const image = () =>
    Object.assign(new EventTarget(), {
      complete: false,
      naturalWidth: 0,
      decode: () => Promise.resolve(),
    });

  it("waits for decode on a cold load and skips the reveal on a cache hit", async () => {
    const img = image();
    let state = "";
    const stop = watchImageLoad(img, (next) => {
      state = next;
    });
    img.dispatchEvent(new Event("load"));
    expect(state).toBe("loading");
    await Promise.resolve();
    expect(state).toBe("revealed");
    stop();

    const cached = Object.assign(image(), { complete: true, naturalWidth: 240 });
    watchImageLoad(cached, (next) => {
      state = next;
    });
    expect(state).toBe("ready");
  });

  it("recovers on retry and ignores a late decode after the image changes", async () => {
    const img = image();
    const states: string[] = [];
    const stop = watchImageLoad(img, (next) => states.push(next));
    img.dispatchEvent(new Event("error"));
    expect(states).toEqual(["loading", "failed"]);
    stop();
    const retry = image();
    watchImageLoad(retry, (next) => states.push(next));
    retry.dispatchEvent(new Event("load"));
    await Promise.resolve();
    expect(states).toEqual(["loading", "failed", "loading", "revealed"]);

    const stale = image();
    const detach = watchImageLoad(stale, (next) => states.push(next));
    stale.dispatchEvent(new Event("load"));
    detach();
    await Promise.resolve();
    expect(states).toEqual(["loading", "failed", "loading", "revealed", "loading"]);
  });
});
