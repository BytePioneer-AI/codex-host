import { describe, expect, it } from "vitest";
import {
  buildNativeSettingsIndex,
  getNativeSettingsBridge,
} from "../src/client/native-settings.ts";

describe("native settings bridge", () => {
  it("accepts only a complete v1 iOS bridge", () => {
    const bridge = {
      version: 1,
      platform: "ios",
      present() {},
      dismiss() {},
      onEvent: () => () => {},
    };
    expect(
      getNativeSettingsBridge({ __codexhostMobileSettings: bridge } as unknown as Window),
    ).toBe(bridge);
    expect(getNativeSettingsBridge({} as Window)).toBeUndefined();
    expect(
      getNativeSettingsBridge({
        __codexhostMobileSettings: { ...bridge, version: 2 },
      } as unknown as Window),
    ).toBeUndefined();
    expect(
      getNativeSettingsBridge({
        __codexhostMobileSettings: { version: 1, platform: "ios", present() {} },
      } as unknown as Window),
    ).toBeUndefined();
  });

  it("projects groups with resolved keywords and current badge values", () => {
    const updateAvailable = true;
    const index = buildNativeSettingsIndex(
      [
        {
          key: "preferences",
          label: "Preferences",
          rows: [
            {
              id: "appearance",
              order: 0,
              label: "Appearance",
              icon: "appearance",
              keywords: () => ["theme"],
            },
          ],
        },
        {
          key: "cx-ext",
          label: undefined,
          rows: [
            {
              id: "updates",
              order: 1,
              label: "Updates",
              badge: { subscribe: () => () => {}, getSnapshot: () => updateAvailable },
            },
          ],
        },
      ],
      { title: "Settings", searchPlaceholder: "Search", searchEmpty: "None", badgeLabel: "Update" },
    );
    expect(index).toEqual({
      title: "Settings",
      searchPlaceholder: "Search",
      searchEmpty: "None",
      badgeLabel: "Update",
      groups: [
        {
          key: "preferences",
          label: "Preferences",
          rows: [
            {
              id: "appearance",
              label: "Appearance",
              icon: "appearance",
              badge: false,
              keywords: ["theme"],
            },
          ],
        },
        { key: "cx-ext", rows: [{ id: "updates", label: "Updates", badge: true, keywords: [] }] },
      ],
    });
  });
});
