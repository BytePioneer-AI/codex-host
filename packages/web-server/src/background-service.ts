import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  webRelayPinSchema,
  webRelayProtocolSchema,
  webRelayUrlSchema,
} from "@codexhost/shared-contracts";
import type { DataDir } from "./store.ts";
import { RequestTrust } from "./request-trust.ts";
import { relayHost } from "./remote-relay/settings.ts";
import {
  LOCAL_COMPUTER_NAME_MAX_LENGTH,
  normalizeCustomLocalComputerName,
} from "./local-computer-name.ts";

export const SETTINGS_CHANGED_EXIT_CODE = 42;

const serviceSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(4400),
  localName: z.string().trim().min(1).max(LOCAL_COMPUTER_NAME_MAX_LENGTH).optional(),
  publicUrl: z
    .string()
    .transform((value) => {
      publicAccessUrl(value);
      return value;
    })
    .optional(),
  relayHost: z.string().optional(),
  relayKind: z.enum(["official", "self-hosted"]).optional(),
  relayProtocol: webRelayProtocolSchema.optional(),
  relayV2Url: webRelayUrlSchema.optional(),
  relayV2DialUrl: webRelayUrlSchema.optional(),
  relayV2AccessKey: z.string().max(1024).optional(),
  relayV2Pin: webRelayPinSchema.optional(),
  relayV2WebEntryUrl: webRelayUrlSchema.optional(),
  relayEnabled: z.boolean().default(false),
  relayRegistrations: z
    .record(
      z.string(),
      z.object({
        name: z.string().optional(),
        invite: z.string().optional(),
        hostname: z.string().optional(),
      }),
    )
    .default({}),
  trustedProxies: z
    .string()
    .transform((value) => {
      new RequestTrust(value);
      return value;
    })
    .optional(),
});

export function publicAccessUrl(value: string): string {
  if (!URL.canParse(value) || !/^https?:\/\/[^\\/?#]+\/?$/iu.test(value)) {
    throw new Error(
      "--public-url: only an http or https site root is supported (no path, query or fragment)",
    );
  }
  const url = new URL(value);
  if (url.username !== "" || url.password !== "") {
    throw new Error("--public-url: user information is not allowed");
  }
  return url.href;
}

export function hasExplicitServicePort(data: DataDir): boolean {
  const file = data.path("service.json");
  if (!existsSync(file)) return false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return (
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      Object.hasOwn(raw, "port") &&
      (raw as Record<string, unknown>).port !== undefined
    );
  } catch {
    return false;
  }
}

export function readServiceOptions(data: DataDir) {
  const file = data.path("service.json");
  const { relayName, relayInvite, relayHostname, ...saved } = serviceSchema
    .extend({
      relayName: z.string().optional(),
      relayInvite: z.string().optional(),
      relayHostname: z.string().optional(),
    })
    .parse(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  const host = relayHost(saved);
  if (
    host &&
    (relayName !== undefined || relayInvite !== undefined || relayHostname !== undefined)
  ) {
    saved.relayRegistrations[host] = {
      ...(relayName === undefined ? {} : { name: relayName }),
      ...(relayInvite === undefined ? {} : { invite: relayInvite }),
      ...(relayHostname === undefined ? {} : { hostname: relayHostname }),
      ...saved.relayRegistrations[host],
    };
  }
  return saved;
}

export function writeServiceOptions(
  data: DataDir,
  options: ReturnType<typeof readServiceOptions>,
  explicitPort: boolean = hasExplicitServicePort(data),
): void {
  if (explicitPort) {
    data.writeJson("service.json", options, { mode: 0o600 });
    return;
  }
  const { port: _implicitPort, ...withoutImplicitPort } = options;
  data.writeJson("service.json", withoutImplicitPort, { mode: 0o600 });
}

/** Empty options clear saved values; validation precedes the atomic replacement. */
export function saveServiceOptions(
  data: DataDir,
  options: {
    host?: string;
    port?: string;
    "public-url"?: string;
    "trusted-proxy"?: string;
    relay?: string;
  },
): boolean {
  const wasExplicitPort = hasExplicitServicePort(data);
  const saved = readServiceOptions(data);
  const next: Record<string, unknown> = { ...saved };
  for (const [option, field] of [
    ["host", "host"],
    ["port", "port"],
    ["public-url", "publicUrl"],
    ["relay", "relayHost"],
    ["trusted-proxy", "trustedProxies"],
  ] as const) {
    const value = options[option];
    if (value === undefined) continue;
    if (value === "") Reflect.deleteProperty(next, field);
    else next[field] = option === "port" ? Number(value) : value;
  }
  // --relay only supplies the self-hosted address; an explicit kind always wins.
  if (options.relay !== undefined && next.relayHost !== saved.relayHost) {
    if (saved.relayEnabled)
      throw new Error("Turn off relay access before changing its control address");
  }
  const result = serviceSchema.safeParse(next);
  if (!result.success) throw new Error(z.prettifyError(result.error));
  const validated = result.data;
  if (isDeepStrictEqual(serviceSchema.parse(saved), validated)) return false;
  const nextExplicitPort = options.port === undefined ? wasExplicitPort : options.port !== "";
  writeServiceOptions(data, validated, nextExplicitPort);
  return true;
}

export function readLocalComputerName(data: DataDir): string | null {
  try {
    return normalizeCustomLocalComputerName(readServiceOptions(data).localName);
  } catch {
    return null;
  }
}

/** Persist or clear the custom display name for this computer in `service.json` without restarting Web. */
export function saveLocalComputerName(
  data: DataDir,
  name: string | null | undefined,
): string | null {
  const normalized = normalizeCustomLocalComputerName(name);
  const wasExplicitPort = hasExplicitServicePort(data);
  const saved = readServiceOptions(data);
  const next: Record<string, unknown> = { ...saved };
  if (normalized === null) {
    Reflect.deleteProperty(next, "localName");
  } else {
    next.localName = normalized;
  }
  const result = serviceSchema.safeParse(next);
  if (!result.success) throw new Error(z.prettifyError(result.error));
  const validated = result.data;
  if (!isDeepStrictEqual(serviceSchema.parse(saved), validated)) {
    writeServiceOptions(data, validated, wasExplicitPort);
  }
  return validated.localName ?? null;
}
