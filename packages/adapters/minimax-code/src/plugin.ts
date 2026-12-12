import type { HarnessPluginModule } from "@codexhost/harness-adapter/plugin";
import { MiniMaxCodeAdapter } from "./adapter.js";

export const createHarnessAdapter: HarnessPluginModule["createHarnessAdapter"] = (context) =>
  new MiniMaxCodeAdapter(context.environment, context.launchCommand, {
    ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
  });
