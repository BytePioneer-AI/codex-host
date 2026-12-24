/** Per-mode pairing flows (official relay, self-hosted relay, LAN, custom public URL). */
import {
  webRelayHostSchema,
  webRelayNameSchema,
  type WebAccessState,
  type WebNetworkAccessUrl,
} from "@codexhost/shared-contracts";
import { publicAccessUrl } from "./background-service.ts";
import { RequestTrust } from "./request-trust.ts";
import { OFFICIAL_RELAY_HOST, OFFICIAL_RELAY_V2_URL } from "./remote-relay/settings.ts";
import {
  PairingCancelledError,
  createStyle,
  promptText,
  selectMenu,
  startSpinner,
  supportsColor,
  type TerminalIO,
} from "./terminal-ui.ts";
import type { PairLocale, PairMessages } from "./web-pair-i18n.ts";
import {
  LocalRpcError,
  callLanSet,
  callPublicUrlSet,
  callRelayPair,
  callRelaySet,
  fetchAccessState,
  fetchPublicUrlConfig,
  waitForWebReconnect,
  type LocalWebTarget,
  type PublicUrlConfig,
} from "./web-pair-client.ts";

export type PairMode = "official-relay" | "self-hosted-relay" | "lan" | "public-url";

export interface PairResult {
  readonly url: string;
  readonly token: string;
  readonly mode?: PairMode;
}

const OFFICIAL_NAME_PATTERN = /^(?:[a-z0-9]{4,20})?$/u;

/** Prefer LAN addresses first, then Tailscale IPs; fall back to virtual bridges only if none exist. */
export function selectLanCandidates(urls: readonly WebNetworkAccessUrl[]): WebNetworkAccessUrl[] {
  const lan = urls.filter((entry) => entry.kind === "lan");
  const tailscale = urls.filter((entry) => entry.kind === "tailscale");
  const direct = [...lan, ...tailscale];
  if (direct.length > 0) return direct;
  return urls.filter((entry) => entry.kind === "virtual");
}

function relayRejectionReason(error: unknown): string | undefined {
  if (!(error instanceof LocalRpcError) || error.code !== "relay/unavailable") return undefined;
  if (typeof error.details.reason === "string" && error.details.reason !== "") {
    return error.details.reason;
  }
  const match = /\((invite|name-taken|banned|replaced|rejected|unsupported-version)\)/u.exec(
    error.message,
  );
  return match?.[1];
}

function describeCurrentRelay(
  relay: NonNullable<WebAccessState["relay"]>,
  locale: PairLocale,
): string {
  if (relay.kind === "official") {
    const label =
      locale === "zh" ? "官方中转" : locale === "es" ? "Relay oficial" : "Official Relay";
    if (relay.protocol === "v2") {
      return `${label} · ${relay.v2OfficialUrl ?? OFFICIAL_RELAY_V2_URL}`;
    }
    return relay.officialHostname
      ? `${label} · ${relay.officialHostname}`
      : `${label} · ${relay.officialHost}`;
  }
  const label =
    locale === "zh" ? "自建中转" : locale === "es" ? "Relay autohospedado" : "Self-hosted Relay";
  const target =
    relay.protocol === "v2" ? (relay.v2CustomUrl ?? relay.customHost) : relay.customHost;
  return target ? `${label} · ${target}` : label;
}

function hasDifferentConfiguredRelay(
  relay: NonNullable<WebAccessState["relay"]> | undefined,
  targetHost: string,
): boolean {
  if (!relay) return false;
  const currentHost = relay.kind === "official" ? relay.officialHost : relay.customHost;
  if (currentHost?.toLowerCase() === targetHost.toLowerCase()) return false;
  return Boolean(
    relay.enabled ||
    relay.customHost ||
    (relay.kind === "official" && (relay.officialHostname || relay.enabled)),
  );
}

async function writeStdout(output: TerminalIO["output"], text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    output.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

async function confirmYesNo(
  prompt: string,
  msg: PairMessages,
  io: TerminalIO,
  defaultYes = true,
): Promise<boolean> {
  return selectMenu<boolean>({
    prompt,
    options: [
      { value: true, label: msg.confirmYes },
      { value: false, label: msg.confirmNo },
    ],
    initialIndex: defaultYes ? 0 : 1,
    acceptYesNoKeys: true,
    io,
  });
}

async function waitForRelayPairWithRetry(
  target: LocalWebTarget,
  options: {
    kind: "official" | "self-hosted";
    host?: string;
    waitingText: string;
    msg: PairMessages;
    io: TerminalIO;
  },
): Promise<PairResult> {
  const { kind, host, msg, io } = options;
  const style = createStyle(supportsColor(io));
  for (;;) {
    const spinner = startSpinner(options.waitingText, io, {
      showElapsed: true,
      maxSeconds: 60,
    });
    try {
      const pair = await callRelayPair(target, kind === "self-hosted" ? host : undefined);
      spinner.stop();
      return { ...pair, mode: kind === "official" ? "official-relay" : "self-hosted-relay" };
    } catch (error) {
      spinner.stop();
      const reason = relayRejectionReason(error);
      if (kind === "official" && reason === "invite") {
        await writeStdout(io.output, `${style.yellow("!")} ${msg.inviteRequiredNotice}\n`);
        const invite = await promptText({
          prompt: msg.promptInviteCode,
          hint: msg.promptInviteCodeHint,
          io,
        });
        if (!invite) throw new PairingCancelledError();
        const name = await promptText({
          prompt: msg.promptOfficialName,
          hint: msg.promptOfficialNameHint,
          validate: (val) =>
            OFFICIAL_NAME_PATTERN.test(val) ? undefined : msg.invalidOfficialName,
          io,
        });
        await callRelaySet(target, {
          enabled: true,
          kind: "official",
          invite,
          ...(name ? { name } : {}),
        });
        continue;
      }
      if (reason === "name-taken") {
        await writeStdout(io.output, `${style.yellow("!")} ${msg.nameTakenNotice}\n`);
        if (kind === "official") {
          const name = await promptText({
            prompt: msg.promptOfficialName,
            hint: msg.promptOfficialNameHint,
            validate: (val) =>
              OFFICIAL_NAME_PATTERN.test(val) ? undefined : msg.invalidOfficialName,
            io,
          });
          await callRelaySet(target, { enabled: true, kind: "official", name });
        } else {
          const name = await promptText({
            prompt: msg.promptSelfHostedName,
            hint: msg.promptSelfHostedNameHint,
            validate: (val) =>
              webRelayNameSchema.safeParse(val).success ? undefined : msg.invalidSelfHostedName,
            io,
          });
          await callRelaySet(target, {
            enabled: true,
            kind: "self-hosted",
            ...(host === undefined ? {} : { host }),
            name,
          });
        }
        continue;
      }
      throw error;
    }
  }
}

export async function pairOfficialRelayInteractive(
  target: LocalWebTarget,
  access: WebAccessState,
  msg: PairMessages,
  io: TerminalIO,
): Promise<PairResult> {
  const relay = access.relay;
  if (relay && relay.kind !== "official") {
    if (relay.enabled) {
      const ok = await confirmYesNo(
        msg.confirmSwitchToOfficial(
          (relay.protocol === "v2" ? relay.v2CustomUrl : relay.customHost) ?? OFFICIAL_RELAY_HOST,
        ),
        msg,
        io,
        true,
      );
      if (!ok) throw new PairingCancelledError();
      await callRelaySet(target, { enabled: false });
    }
    await callRelaySet(target, { enabled: true, kind: "official" });
  }
  return waitForRelayPairWithRetry(target, {
    kind: "official",
    waitingText: msg.waitingOfficialRelay,
    msg,
    io,
  });
}

export async function pairSelfHostedRelayInteractive(
  target: LocalWebTarget,
  access: WebAccessState,
  locale: PairLocale,
  msg: PairMessages,
  io: TerminalIO,
  explicitHost?: string,
): Promise<PairResult> {
  const relay = access.relay;
  const host =
    explicitHost !== undefined
      ? webRelayHostSchema.parse(explicitHost)
      : await promptText({
          prompt: msg.promptSelfHostedHost,
          ...(relay?.customHost
            ? { defaultValue: relay.customHost }
            : { hint: msg.promptSelfHostedHostHint }),
          validate: (val) =>
            webRelayHostSchema.safeParse(val).success ? undefined : msg.invalidRelayHost,
          io,
        }).then((val) => webRelayHostSchema.parse(val));

  const currentHost = relay?.kind === "official" ? relay.officialHost : relay?.customHost;
  const differs =
    currentHost?.toLowerCase() !== host.toLowerCase() || relay?.kind !== "self-hosted";
  if (differs) {
    if (relay?.enabled) {
      const ok = await confirmYesNo(
        msg.confirmSwitchRelay(describeCurrentRelay(relay, locale), host),
        msg,
        io,
        true,
      );
      if (!ok) throw new PairingCancelledError();
      await callRelaySet(target, { enabled: false });
    }
    await callRelaySet(target, { enabled: true, kind: "self-hosted", host });
  }

  return waitForRelayPairWithRetry(target, {
    kind: "self-hosted",
    host,
    waitingText: msg.waitingSelfHostedRelay(host),
    msg,
    io,
  });
}

export async function pairExplicitRelayInteractive(
  target: LocalWebTarget,
  explicitHost: string,
  locale: PairLocale,
  msg: PairMessages,
  io: TerminalIO,
): Promise<PairResult> {
  const parsed = webRelayHostSchema.safeParse(explicitHost);
  if (!parsed.success) throw new Error("--relay requires a DNS hostname");
  const host = parsed.data;
  const access = await fetchAccessState(target);
  const relay = access.relay;

  const resolveConflict = async (): Promise<PairResult> => {
    const currentDesc = relay
      ? describeCurrentRelay(relay, locale)
      : locale === "zh"
        ? "当前配置"
        : locale === "es"
          ? "configuración actual"
          : "current configuration";
    const choice = await selectMenu<"reuse" | "switch" | "cancel">({
      prompt: msg.relayConflictPrompt(currentDesc, host),
      options: [
        { value: "reuse", label: msg.relayConflictReuse(currentDesc) },
        { value: "switch", label: msg.relayConflictSwitch(host) },
        { value: "cancel", label: msg.relayConflictCancel },
      ],
      initialIndex: 0,
      io,
    });
    if (choice === "cancel") throw new PairingCancelledError();
    if (choice === "reuse") {
      if (relay?.kind === "official") {
        return waitForRelayPairWithRetry(target, {
          kind: "official",
          waitingText: msg.waitingOfficialRelay,
          msg,
          io,
        });
      }
      return waitForRelayPairWithRetry(target, {
        kind: "self-hosted",
        ...(relay?.customHost ? { host: relay.customHost } : {}),
        waitingText: msg.waitingSelfHostedRelay(relay?.customHost ?? host),
        msg,
        io,
      });
    }
    if (relay?.enabled) {
      await callRelaySet(target, { enabled: false });
    }
    await callRelaySet(target, { enabled: true, kind: "self-hosted", host });
    return waitForRelayPairWithRetry(target, {
      kind: "self-hosted",
      host,
      waitingText: msg.waitingSelfHostedRelay(host),
      msg,
      io,
    });
  };

  if (relay && hasDifferentConfiguredRelay(relay, host)) {
    return resolveConflict();
  }

  try {
    return await waitForRelayPairWithRetry(target, {
      kind: "self-hosted",
      host,
      waitingText: msg.waitingSelfHostedRelay(host),
      msg,
      io,
    });
  } catch (error) {
    if (error instanceof LocalRpcError && error.code === "relay/configured") {
      return resolveConflict();
    }
    throw error;
  }
}

async function pickLanCandidate(
  candidates: readonly WebNetworkAccessUrl[],
  interactive: boolean,
  msg: PairMessages,
  io: TerminalIO,
): Promise<WebNetworkAccessUrl> {
  const nonVirtual = candidates.filter((entry) => entry.kind !== "virtual");
  if (!interactive || nonVirtual.length <= 1) {
    return candidates[0]!;
  }
  return selectMenu<WebNetworkAccessUrl>({
    prompt: msg.selectLanIpPrompt,
    options: nonVirtual.map((entry, idx) => ({
      value: entry,
      label: `${entry.url} (${entry.kind === "tailscale" ? "Tailscale" : "LAN"})`,
      ...(idx === 0 ? { badge: msg.recommendedBadge } : {}),
    })),
    initialIndex: 0,
    io,
  });
}

export async function pairLan(
  target: LocalWebTarget,
  options: {
    interactive: boolean;
    quiet?: boolean;
    msg: PairMessages;
    io: TerminalIO;
    initialAccess?: WebAccessState;
    restartTimeoutMs?: number;
    restartPollMs?: number;
  },
): Promise<PairResult> {
  const { interactive, msg, io } = options;
  let access = options.initialAccess ?? (await fetchAccessState(target));
  if (access.background === undefined) {
    const candidates = selectLanCandidates(access.networkUrls);
    if (candidates.length === 0) throw new Error(msg.lanForegroundUnavailable);
    const chosen = await pickLanCandidate(candidates, interactive, msg, io);
    return { url: chosen.url, token: access.secret, mode: "lan" };
  }

  if (!access.background.lan) {
    if (interactive) {
      const ok = await confirmYesNo(msg.confirmEnableLan, msg, io, true);
      if (!ok) throw new PairingCancelledError();
    }
    const { changed, restarting } = await callLanSet(target, true);
    if (changed && restarting !== false) {
      const spinner = startSpinner(msg.waitingWebRestartLan, io, {
        showElapsed: true,
        ...(options.quiet ? { quiet: true } : {}),
      });
      try {
        access = await waitForWebReconnect(target, (state) => state.background?.lan === true, {
          ...(options.restartTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.restartTimeoutMs }),
          ...(options.restartPollMs === undefined ? {} : { pollMs: options.restartPollMs }),
          timeoutMessage: msg.restartTimeoutError,
        });
        spinner.stop();
      } catch (error) {
        spinner.stop();
        throw error;
      }
    } else {
      access = await fetchAccessState(target);
      if (access.background?.lan !== true) throw new Error(msg.lanNoAddressError);
    }
  }

  const candidates = selectLanCandidates(access.networkUrls);
  if (candidates.length === 0) throw new Error(msg.lanNoAddressError);
  const chosen = await pickLanCandidate(candidates, interactive, msg, io);
  return { url: chosen.url, token: access.secret, mode: "lan" };
}

export async function pairPublicUrl(
  target: LocalWebTarget,
  options: {
    interactive: boolean;
    quiet?: boolean;
    explicitUrl?: string;
    explicitTrustedProxy?: string;
    msg: PairMessages;
    io: TerminalIO;
    initialAccess?: WebAccessState;
    initialConfig?: PublicUrlConfig;
    restartTimeoutMs?: number;
    restartPollMs?: number;
  },
): Promise<PairResult> {
  const { interactive, msg, io } = options;
  let access = options.initialAccess ?? (await fetchAccessState(target));
  if (access.background === undefined) {
    throw new Error(msg.publicUrlForegroundUnavailable);
  }
  const existingConfig = options.initialConfig ?? (await fetchPublicUrlConfig(target));
  const existingPublicUrl =
    existingConfig?.publicUrl ?? access.networkUrls.find((entry) => entry.kind === "public")?.url;
  const existingProxies = existingConfig?.trustedProxies;

  let nextPublicUrl: string;
  let nextTrustedProxies: string | undefined;

  if (options.explicitUrl !== undefined) {
    nextPublicUrl = publicAccessUrl(options.explicitUrl);
    if (options.explicitTrustedProxy !== undefined) {
      if (options.explicitTrustedProxy !== "") new RequestTrust(options.explicitTrustedProxy);
      nextTrustedProxies = options.explicitTrustedProxy;
    }
  } else {
    const rawUrl = await promptText({
      prompt: msg.promptPublicUrl,
      ...(existingPublicUrl
        ? { defaultValue: existingPublicUrl }
        : { hint: msg.promptPublicUrlHint }),
      validate: (value) => {
        try {
          publicAccessUrl(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      io,
    });
    nextPublicUrl = publicAccessUrl(rawUrl);

    const rawProxy = await promptText({
      prompt: msg.promptTrustedProxy,
      ...(existingProxies
        ? { defaultValue: existingProxies, hint: msg.promptTrustedProxyClearHint }
        : { hint: msg.promptTrustedProxyHint }),
      validate: (value) => {
        if (value === "" || value === "-") return undefined;
        try {
          new RequestTrust(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      io,
    });
    if (rawProxy === "-") {
      nextTrustedProxies = "";
    } else if (rawProxy !== "") {
      nextTrustedProxies = rawProxy;
    }
  }

  const normalizedExistingUrl = existingPublicUrl ? publicAccessUrl(existingPublicUrl) : undefined;
  const proxyWillChange =
    nextTrustedProxies !== undefined &&
    (nextTrustedProxies === ""
      ? existingProxies !== undefined
      : nextTrustedProxies !== existingProxies);
  const urlWillChange = nextPublicUrl !== normalizedExistingUrl;

  if (interactive && (urlWillChange || proxyWillChange)) {
    const ok = await confirmYesNo(msg.confirmSavePublicUrl, msg, io, true);
    if (!ok) throw new PairingCancelledError();
  }

  const saved = await callPublicUrlSet(target, {
    publicUrl: nextPublicUrl,
    ...(nextTrustedProxies === undefined ? {} : { trustedProxies: nextTrustedProxies }),
  });

  if (saved.changed) {
    const spinner = startSpinner(msg.waitingWebRestartPublicUrl, io, {
      showElapsed: true,
      ...(options.quiet ? { quiet: true } : {}),
    });
    try {
      access = await waitForWebReconnect(
        target,
        (state) =>
          state.networkUrls.some(
            (entry) => entry.kind === "public" && publicAccessUrl(entry.url) === nextPublicUrl,
          ),
        {
          ...(options.restartTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.restartTimeoutMs }),
          ...(options.restartPollMs === undefined ? {} : { pollMs: options.restartPollMs }),
          timeoutMessage: msg.restartTimeoutError,
        },
      );
      spinner.stop();
    } catch (error) {
      spinner.stop();
      throw error;
    }
  } else {
    access = await fetchAccessState(target);
  }

  return { url: nextPublicUrl, token: access.secret, mode: "public-url" };
}
