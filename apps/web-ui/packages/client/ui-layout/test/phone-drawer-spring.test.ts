import { rubberBandClamp } from "@deepseek-ai/dsh-client-ui-primitives";
import { describe, expect, it } from "vitest";
import { createPhoneDrawerSpring, rubberBandTravel } from "../src/client/phone-drawer-spring.ts";

describe("phone drawer spring", () => {
  it("leaves at the speed it was given and ends at rest on the target", () => {
    for (const velocity of [0, 900, -900]) {
      const spring = createPhoneDrawerSpring({ x: -200, velocity }, 0);
      expect(spring.at(0).x).toBeCloseTo(-200);
      expect(spring.at(0).velocity).toBeCloseTo(velocity);
      expect(spring.at(spring.duration)).toEqual({ x: 0, velocity: 0 });
      expect(Math.abs(spring.at(spring.duration - 1).x)).toBeLessThan(1);
      expect(spring.positions[0]).toBeCloseTo(-200);
      expect(spring.positions.at(-1)).toBe(0);
    }
  });

  it("reports the velocity its positions actually have", () => {
    const spring = createPhoneDrawerSpring({ x: 300, velocity: 1200 }, 0);
    for (const time of [20, 80, 160]) {
      const measured = (spring.at(time + 0.5).x - spring.at(time - 0.5).x) * 1000;
      expect(spring.at(time).velocity).toBeCloseTo(measured, 0);
    }
  });

  it("does not shoot past the target on a hard flick", () => {
    const { positions } = createPhoneDrawerSpring({ x: -40, velocity: 6000 }, 0);
    expect(Math.max(...positions)).toBeLessThan(1);
  });

  it("recovers the finger travel behind a resisted position", () => {
    for (const travel of [-120, -8, 0, 30, 200]) {
      expect(rubberBandTravel(rubberBandClamp(travel, 0, 0, 316), 316)).toBeCloseTo(travel);
    }
  });
});
