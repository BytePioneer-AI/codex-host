// SPDX-License-Identifier: LGPL-3.0-only

import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { GrokBotAdapter } from "./adapter.js";

export function createHarnessAdapter(context: HarnessPluginContext): GrokBotAdapter {
  return new GrokBotAdapter({
    authSlotsDir: context.authSlotsDir,
    openLocalUrl: context.openLocalUrl,
  });
}
