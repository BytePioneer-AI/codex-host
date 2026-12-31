import { z } from "zod";

export const NETWORK_PROXY_GET_METHOD = "codexhost/network-proxy/get";
export const NETWORK_PROXY_SET_METHOD = "codexhost/network-proxy/set";
export const NETWORK_PROXY_RPC_METHODS = [
  NETWORK_PROXY_GET_METHOD,
  NETWORK_PROXY_SET_METHOD,
] as const;

export function isNetworkProxyMethod(method: string): boolean {
  return (NETWORK_PROXY_RPC_METHODS as readonly string[]).includes(method);
}

export const NETWORK_PROXY_BYPASS_MAX_ENTRIES = 100;

/**
 * An `http(s)://host[:port]` address. SOCKS is refused because the Host's own requests cannot use
 * it, and credentials because every child process can read the resulting environment. The port is
 * always written out: without one, curl assumes 1080 while other clients use the scheme's default.
 */
export const networkProxyUrlSchema = z
  .string()
  .trim()
  .max(2_048)
  .transform((value, context) => {
    const url = /^https?:\/\/[^\s/?#@\\]+\/?$/iu.test(value) ? URL.parse(value) : null;
    if (url && url.port !== "0") {
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      return `${url.protocol}//${url.hostname}:${port}`;
    }
    context.addIssue({
      code: "custom",
      message: "Proxy address must be http://host:port or https://host:port without credentials",
    });
    return z.NEVER;
  });

/** One `NO_PROXY` entry; lists are joined with commas, so an entry cannot contain one. */
export const networkProxyBypassEntrySchema = z
  .string()
  .max(255)
  .regex(/^[^\s,;/@\p{Cc}]+(?:\/\d{1,3})?$/u);

const bypassListSchema = z
  .array(networkProxyBypassEntrySchema)
  .max(NETWORK_PROXY_BYPASS_MAX_ENTRIES);

export const networkProxyGetParamsSchema = z.strictObject({});
/** `proxyUrl: null` turns the saved proxy off and keeps the bypass list for later. */
export const networkProxySetParamsSchema = z.strictObject({
  proxyUrl: networkProxyUrlSchema.nullable(),
  bypassList: bypassListSchema,
});
export type NetworkProxySetParams = z.infer<typeof networkProxySetParamsSchema>;

export const networkProxyEffectiveSourceSchema = z.enum(["app", "env", "system", "direct"]);
export type NetworkProxyEffectiveSource = z.infer<typeof networkProxyEffectiveSourceSchema>;

export const networkProxySettingsSchema = z.object({
  proxyUrl: networkProxyUrlSchema.nullable(),
  bypassList: bypassListSchema,
  /** The saved proxy the running Host was started with; `null` when it was not applied. */
  appliedProxyUrl: z.string().nullable(),
  /** The bypass list that proxy was started with; empty when no saved proxy was applied. */
  appliedBypassList: z.array(z.string()),
  /** Read-only source of the proxy currently active in the running Host process. */
  effectiveProxySource: networkProxyEffectiveSourceSchema.optional(),
  /** Read-only sanitized `protocol://host[:port]` address active in the running Host; `null` when direct. */
  effectiveProxyUrl: z.string().nullable().optional(),
});
export type NetworkProxySettings = z.infer<typeof networkProxySettingsSchema>;
