import path from "node:path";
import { build } from "esbuild";
import { CdpClient, listCdpTargets } from "../../packages/desktop-control/dist/index.js";

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--endpoint")
  throw new Error(
    "usage: node tools/renderer-binding/thread-unread-probe.mjs --endpoint <loopback-http-url>",
  );
const endpoint = new URL(args[1]);
if (
  endpoint.protocol !== "http:" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
)
  throw new Error("Thread unread probe requires a loopback HTTP endpoint");

let client;
try {
  // An overlay is another page at the same URL. Select the existing primary catalog;
  // do not inject a Controller, refresh its catalog, or reload any Renderer.
  for (const target of await listCdpTargets(endpoint.href)) {
    if (target.type !== "page" || !target.url.startsWith("app://-/")) continue;
    const candidate = await CdpClient.connect(target.webSocketDebuggerUrl);
    let retained = false;
    try {
      if (
        await candidate.evaluate(
          "!!window.__codexhostLoadedModulesV1?.complete && !!document.querySelector('main')",
        )
      ) {
        if (client) throw new Error("Ambiguous primary Renderer");
        client = candidate;
        retained = true;
      }
    } finally {
      if (!retained) candidate.close();
    }
  }
  if (!client) throw new Error("Primary Renderer unavailable");
  const { outputFiles } = await build({
    entryPoints: [path.join(import.meta.dirname, "thread-unread-probe-entry.ts")],
    bundle: true,
    platform: "browser",
    target: "es2024",
    format: "iife",
    globalName: "UnreadProbe",
    write: false,
  });
  const result = await client.evaluate(
    `(async () => { ${outputFiles[0].text}; return await UnreadProbe.inspect(); })()`,
  );
  console.log(JSON.stringify(result));
  if (result.state !== "pass") process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ state: "unverified", reason: "native-inspection-unavailable" }));
  process.exitCode = 1;
} finally {
  client?.close();
}
