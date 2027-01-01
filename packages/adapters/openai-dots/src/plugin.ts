// SPDX-License-Identifier: LGPL-3.0-only
// Pure plugin factory for OpenAI Dots (`openai-dots`).

import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { OpenAiDotsAdapter } from "./adapter.js";

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  return new OpenAiDotsAdapter({
    environment: context.environment,
  });
}
