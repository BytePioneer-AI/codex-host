import { lookup } from "node:dns/promises";
import { request } from "node:http";
import qrcode from "qrcode-terminal";
import { z } from "zod";
import { publicAccessUrl } from "./background-service.ts";
import { RELAY_PAIR_METHOD, RELAY_PAIR_TIMEOUT_MS } from "./remote-relay/rpc.ts";

const replySchema = z.object({
  result: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      value: z.object({ url: z.string(), token: z.string().min(1) }),
    }),
    z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
  ]),
});

export async function pairWeb(
  loginUrl: string,
  controlHost?: string,
): Promise<{ url: string; token: string }> {
  const local = URL.parse(loginUrl);
  const token = local?.searchParams.get("token");
  if (
    local?.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(local.hostname) ||
    local.username ||
    local.password ||
    !token
  )
    throw new Error(
      "Web pairing requires a loopback or wildcard Web listener with authentication.",
    );

  const hostname =
    local.hostname === "localhost" ? (await lookup("localhost")).address : local.hostname;
  if (local.hostname === "localhost" && hostname !== "127.0.0.1" && hostname !== "::1")
    throw new Error("Web pairing requires localhost to resolve to a loopback address.");

  const body = JSON.stringify({
    type: "client-request",
    rpcId: "web-pair",
    method: RELAY_PAIR_METHOD,
    payload: { args: { host: controlHost } },
  });
  // A one-shot direct connection ignores proxy settings and does not follow redirects.
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      new URL(`/api/${RELAY_PAIR_METHOD}`, local),
      {
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(RELAY_PAIR_TIMEOUT_MS + 5_000),
        ...(local.hostname === "localhost" ? { hostname } : {}),
        headers: {
          host: local.host,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
      },
      (res) => {
        res.on("error", reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Local Web rejected pairing (HTTP ${String(res.statusCode)}).`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.once("end", () => resolve(body));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
  let value: unknown;
  try {
    value = JSON.parse(response);
  } catch {
    throw new Error("Invalid pairing response from local Web.");
  }
  const reply = replySchema.safeParse(value);
  if (!reply.success) throw new Error("Invalid pairing response from local Web.");
  const result = reply.data.result;
  if (!result.ok) {
    if (result.error.code === "gateway/not-found")
      throw new Error(
        "The running Web service does not support pairing. Use Connect Devices, or run `codexhost web --background` from the current installation before retrying.",
      );
    throw new Error(result.error.message);
  }
  const url = publicAccessUrl(result.value.url);
  if (!url.startsWith("https://") || result.value.token === token)
    throw new Error("Local Web did not return a remote URL and access token.");
  return { url, token: result.value.token };
}

export async function printWebPair(
  loginUrl: string,
  controlHost: string | undefined,
  json: boolean,
): Promise<void> {
  const pair = await pairWeb(loginUrl, controlHost);
  let output = JSON.stringify(pair);
  if (!json) {
    const mobile = new URL(pair.url);
    mobile.hash = new URLSearchParams({ token: pair.token }).toString();
    output = [
      "Enter these values in Add Remote Host:",
      `  URL:   ${pair.url}`,
      `  Token: ${pair.token}`,
      `  Phone: ${mobile.href}`,
    ].join("\n");
    if (process.stdout.isTTY)
      qrcode.generate(mobile.href, { small: true }, (code) => (output += `\n${code}`));
  }
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${output}\n`, (error) => (error ? reject(error) : resolve()));
  });
}
