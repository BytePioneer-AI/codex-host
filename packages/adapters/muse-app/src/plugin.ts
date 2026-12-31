// SPDX-License-Identifier: LGPL-3.0-or-later
// Pure plugin factory for Meta Muse (`muse-app`).

import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { MuseAppAdapter } from "./adapter.js";

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  return new MuseAppAdapter({
    authSlotsDir: context.authSlotsDir,
    managedRemoteHost: context.managedRemoteHost,
    platform: context.platform,
  });
}
