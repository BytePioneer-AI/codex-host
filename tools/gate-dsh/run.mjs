import path from "node:path";
import { startVitest } from "vitest/node";

const [version, command, ...extra] = process.argv.slice(2);
if (!version?.trim() || !command || !path.isAbsolute(command) || extra.length) {
  console.error("Usage: npm run gate:dsh -- <exact-version> <absolute-path-to-dsh>");
  process.exitCode = 2;
} else {
  await runGate();
}

async function runGate() {
  const files = [
    "packages/adapters/deepseek-harness/test/generation-selector.test.ts",
    "packages/adapters/deepseek-harness/test/modern/remote-connection.test.ts",
    "packages/adapters/deepseek-harness/test/modern/v4.test.ts",
    "packages/adapters/deepseek-harness/test/modern/v4-journal.test.ts",
    "packages/adapters/deepseek-harness/test/modern/session.test.ts",
    "tools/gate-dsh/lifecycle.real.test.mjs",
  ];
  const vitest = await startVitest("test", files, {
    config: "tests/vitest.config.js",
    watch: false,
    allowOnly: false,
    provide: { dshGate: { command, version } },
  });
  if (process.exitCode) return;

  // A successful Vitest exit alone can mean the real CLI suite was excluded or skipped.
  const modules = vitest.state.getTestModules();
  let passed = 0;
  for (const file of files) {
    const suite = modules.find((item) => item.relativeModuleId === file);
    const tests = suite ? [...suite.children.allTests()] : [];
    if (!tests.length || tests.some((test) => test.result().state !== "passed")) {
      console.error(`Incomplete DSH validation: ${file}`);
      process.exitCode = 1;
      return;
    }
    passed += tests.length;
  }

  console.log(`
### DSH \`${version}\` 验证记录草稿

- ${new Date().toISOString().slice(0, 10)} UTC，${process.platform} ${process.arch}，Node.js ${process.version}。
- \`npm run gate:dsh\` 共 ${passed} 项通过。定向测试覆盖版本选择、Remote、V4 历史与会话。
- 真实 CLI 使用隔离的 DSH_HOME 和本地 SSE 模型桩，流式输出、取消、回退、冷恢复、继续对话与活动关闭通过。
- 待补充固定标签 \`dsh-v${version}\` 的提交和协议差异审查。未验证真实模型、Desktop 壳或其他平台。
`);
}
