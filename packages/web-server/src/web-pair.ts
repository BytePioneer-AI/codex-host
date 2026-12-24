/** Interactive wizard and scriptable CLI entry point for `codexhost web pair`. */
import qrcode from "qrcode-terminal";
import type { WebAccessState } from "@codexhost/shared-contracts";
import { parseRelayV2PeerLink } from "./remote-relay-v2/links.ts";
import { OFFICIAL_RELAY_HOST, OFFICIAL_RELAY_V2_URL } from "./remote-relay/settings.ts";
import {
  PairingCancelledError,
  createStyle,
  selectMenu,
  supportsColor,
  type SelectOption,
  type TerminalIO,
} from "./terminal-ui.ts";
import {
  detectPairLocale,
  pairMessages,
  parsePairLocale,
  type PairLocale,
  type PairMessages,
} from "./web-pair-i18n.ts";
import {
  callRelayPair,
  fetchAccessState,
  fetchPublicUrlConfig,
  resolveLocalWebTarget,
  type LocalWebTarget,
  type PublicUrlConfig,
} from "./web-pair-client.ts";
import {
  pairExplicitRelayInteractive,
  pairLan,
  pairOfficialRelayInteractive,
  pairPublicUrl,
  pairSelfHostedRelayInteractive,
  selectLanCandidates,
  type PairMode,
  type PairResult,
} from "./web-pair-flows.ts";

export { PairingCancelledError } from "./terminal-ui.ts";
export { detectPairLocale, parsePairLocale, type PairLocale } from "./web-pair-i18n.ts";
export { selectLanCandidates, type PairMode, type PairResult } from "./web-pair-flows.ts";

export interface WebPairCliOptions {
  readonly relay?: string;
  readonly lan?: boolean;
  readonly publicUrl?: string;
  readonly trustedProxy?: string;
  readonly lang?: string;
  readonly json?: boolean;
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
  readonly io?: TerminalIO;
  readonly restartTimeoutMs?: number;
  readonly restartPollMs?: number;
}

export function isInteractivePairing(options: WebPairCliOptions, io: TerminalIO): boolean {
  const env = io.env ?? process.env;
  return Boolean(
    io.input.isTTY &&
    io.output.isTTY &&
    !options.json &&
    !options.nonInteractive &&
    !options.yes &&
    env.CI !== "true",
  );
}

/** Direct non-interactive relay pairing helper (preserved for API and test compatibility). */
export async function pairWeb(
  loginUrl: string,
  controlHost?: string,
): Promise<{ url: string; token: string }> {
  const target = await resolveLocalWebTarget(loginUrl);
  return callRelayPair(target, controlHost);
}

async function writeStdout(output: TerminalIO["output"], text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    output.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

function renderQrCode(value: string): Promise<string> {
  return new Promise<string>((resolve) => {
    qrcode.generate(value, { small: true }, (code) => resolve(code));
  });
}

function buildMobilePairingUrl(url: string, token: string): string {
  const mobile = new URL(url);
  const relayV2 = parseRelayV2PeerLink(url);
  if (relayV2) {
    if (!relayV2.key) {
      const params = new URLSearchParams(mobile.hash.slice(1));
      params.set("key", token);
      mobile.hash = params.toString();
    }
    return mobile.href;
  }
  mobile.hash = new URLSearchParams({ token }).toString();
  return mobile.href;
}

export async function formatPairingOutput(
  pair: PairResult,
  options: { json: boolean; locale: PairLocale; io: TerminalIO },
): Promise<string> {
  if (options.json) {
    return JSON.stringify({ url: pair.url, token: pair.token });
  }
  const msg = pairMessages(options.locale);
  const style = createStyle(supportsColor(options.io));
  const mobileHref = buildMobilePairingUrl(pair.url, pair.token);
  const lines = [
    style.bold(msg.outputHeader),
    `${msg.outputUrlLabel}${style.cyan(pair.url)}`,
    `${msg.outputTokenLabel}${style.green(pair.token)}`,
    `${msg.outputPhoneLabel}${mobileHref}`,
  ];
  if (options.io.output.isTTY) {
    const qr = await renderQrCode(mobileHref);
    lines.push("", style.dim(msg.outputQrHint), qr.trimEnd());
  }
  if (pair.mode === "lan") {
    lines.push("", style.yellow(msg.outputLanHttpNote));
  } else if (pair.mode === "public-url" && pair.url.startsWith("http://")) {
    lines.push("", style.yellow(msg.outputPublicHttpNote));
  }
  return lines.join("\n");
}

function buildModeOptions(
  access: WebAccessState,
  publicConfig: PublicUrlConfig | undefined,
  msg: PairMessages,
  io: TerminalIO,
): SelectOption<PairMode>[] {
  const style = createStyle(supportsColor(io));
  const relay = access.relay;
  const lanUrls = selectLanCandidates(
    access.background?.lan ? access.networkUrls : (access.directCandidates ?? access.networkUrls),
  );
  const savedPublicUrl =
    publicConfig?.publicUrl ?? access.networkUrls.find((entry) => entry.kind === "public")?.url;
  const savedProxies = publicConfig?.trustedProxies;

  const officialActive = Boolean(relay?.enabled && relay.kind === "official");
  const selfHostedActive = Boolean(relay?.enabled && relay.kind === "self-hosted");

  return [
    {
      value: "official-relay",
      label: msg.modeOfficialLabel,
      ...(officialActive ? { badge: msg.currentBadge } : {}),
      preview: () => {
        const lines: string[] = [
          style.dim(
            msg.previewControlHost(
              relay?.protocol === "v2"
                ? (relay.v2OfficialUrl ?? OFFICIAL_RELAY_V2_URL)
                : (relay?.officialHost ?? OFFICIAL_RELAY_HOST),
            ),
          ),
        ];
        if (relay?.protocol === "v2") {
          if (relay.kind === "official" && relay.state.status === "connected") {
            lines.push(msg.previewCurrentAddress(relay.state.url));
          }
        } else if (relay?.officialHostname) {
          lines.push(msg.previewCurrentAddress(`https://${relay.officialHostname}/`));
        }
        if (officialActive) {
          lines.push(
            relay?.state.status === "connected"
              ? style.green(msg.previewStatusConnected)
              : style.cyan(msg.previewStatusConnecting),
          );
        } else if (selfHostedActive) {
          lines.push(
            style.yellow(
              msg.previewOfficialSwitchNote(
                (relay?.protocol === "v2" ? relay.v2CustomUrl : relay?.customHost) ?? "",
              ),
            ),
          );
        } else {
          lines.push(style.dim(msg.previewStatusOff));
        }
        lines.push(style.dim(msg.previewOfficialNote));
        return lines;
      },
    },
    {
      value: "self-hosted-relay",
      label: msg.modeSelfHostedLabel,
      ...(selfHostedActive ? { badge: msg.currentBadge } : {}),
      preview: () => {
        const lines: string[] = [];
        const savedSelfHosted =
          relay?.protocol === "v2" ? (relay.v2CustomUrl ?? relay.customHost) : relay?.customHost;
        if (savedSelfHosted) {
          lines.push(msg.previewSelfHostedSaved(savedSelfHosted));
        } else {
          lines.push(style.dim(msg.previewSelfHostedUnset));
        }
        if (relay?.protocol === "v2") {
          if (relay.kind === "self-hosted" && relay.state.status === "connected") {
            lines.push(msg.previewCurrentAddress(relay.state.url));
          }
        } else if (relay?.customHostname) {
          lines.push(msg.previewCurrentAddress(`https://${relay.customHostname}/`));
        }
        if (selfHostedActive) {
          lines.push(
            relay?.state.status === "connected"
              ? style.green(msg.previewStatusConnected)
              : style.cyan(msg.previewStatusConnecting),
          );
        }
        lines.push(style.dim(msg.previewSelfHostedNote));
        return lines;
      },
    },
    {
      value: "lan",
      label: msg.modeLanLabel,
      preview: () => {
        const lines: string[] = [
          access.background?.lan
            ? style.green(msg.previewLanEnabled)
            : style.yellow(msg.previewLanLoopbackOnly),
        ];
        if (lanUrls.length > 0) {
          lines.push(msg.previewLanCandidates(lanUrls.map((entry) => entry.url)));
        } else {
          lines.push(style.dim(msg.previewLanNoCandidates));
        }
        lines.push(style.dim(msg.previewLanHttpWarning));
        return lines;
      },
    },
    {
      value: "public-url",
      label: msg.modePublicUrlLabel,
      ...(savedPublicUrl ? { badge: msg.currentBadge } : {}),
      preview: () => {
        const lines: string[] = [];
        if (savedPublicUrl) {
          lines.push(msg.previewPublicUrlSaved(savedPublicUrl));
        } else {
          lines.push(style.dim(msg.previewPublicUrlUnset));
        }
        if (savedProxies) {
          lines.push(msg.previewTrustedProxiesSaved(savedProxies));
        }
        lines.push(style.dim(msg.previewPublicUrlNote));
        return lines;
      },
    },
  ];
}

async function runInteractiveWizard(
  target: LocalWebTarget,
  options: WebPairCliOptions,
  io: TerminalIO,
): Promise<{ pair: PairResult; locale: PairLocale }> {
  const defaultLocale = detectPairLocale(io.env);
  let locale: PairLocale;
  if (options.lang !== undefined) {
    locale = parsePairLocale(options.lang);
  } else {
    const langOptions: SelectOption<PairLocale>[] = [
      {
        value: "zh",
        label: "简体中文",
        ...(defaultLocale === "zh" ? { badge: "[默认]" } : {}),
      },
      {
        value: "en",
        label: "English",
        ...(defaultLocale === "en" ? { badge: "[Default]" } : {}),
      },
      {
        value: "es",
        label: "Español",
        ...(defaultLocale === "es" ? { badge: pairMessages("es").languageDefaultBadge } : {}),
      },
    ];
    locale = await selectMenu<PairLocale>({
      header: pairMessages(defaultLocale).wizardBanner,
      prompt: pairMessages(defaultLocale).languagePrompt,
      options: langOptions,
      initialIndex: langOptions.findIndex(({ value }) => value === defaultLocale),
      formatSummary: (selected) =>
        `${pairMessages(selected.value).languageSummary}: ${selected.label}`,
      io,
    });
  }

  try {
    const msg = pairMessages(locale);
    const [access, publicConfig] = await Promise.all([
      fetchAccessState(target),
      fetchPublicUrlConfig(target),
    ]);
    const modeOptions = buildModeOptions(access, publicConfig, msg, io);
    const mode = await selectMenu<PairMode>({
      ...(options.lang !== undefined ? { header: msg.wizardBanner } : {}),
      prompt: msg.modePrompt,
      options: modeOptions,
      initialIndex: 0,
      formatSummary: (selected) => `${msg.modeSummary}: ${selected.label}`,
      io,
    });

    if (mode === "official-relay") {
      return { pair: await pairOfficialRelayInteractive(target, access, msg, io), locale };
    }
    if (mode === "self-hosted-relay") {
      return {
        pair: await pairSelfHostedRelayInteractive(target, access, locale, msg, io),
        locale,
      };
    }
    if (mode === "lan") {
      return {
        pair: await pairLan(target, {
          interactive: true,
          msg,
          io,
          initialAccess: access,
          ...(options.restartTimeoutMs === undefined
            ? {}
            : { restartTimeoutMs: options.restartTimeoutMs }),
          ...(options.restartPollMs === undefined ? {} : { restartPollMs: options.restartPollMs }),
        }),
        locale,
      };
    }
    return {
      pair: await pairPublicUrl(target, {
        interactive: true,
        msg,
        io,
        initialAccess: access,
        ...(publicConfig === undefined ? {} : { initialConfig: publicConfig }),
        ...(options.restartTimeoutMs === undefined
          ? {}
          : { restartTimeoutMs: options.restartTimeoutMs }),
        ...(options.restartPollMs === undefined ? {} : { restartPollMs: options.restartPollMs }),
      }),
      locale,
    };
  } catch (error) {
    if (error instanceof PairingCancelledError) {
      throw new PairingCancelledError(error.message, locale);
    }
    throw error;
  }
}

function validateCliOptions(options: WebPairCliOptions): void {
  const modeCount =
    Number(options.relay !== undefined) +
    Number(Boolean(options.lan)) +
    Number(options.publicUrl !== undefined);
  if (modeCount > 1) {
    throw new Error("--relay, --lan, and --public-url cannot be combined");
  }
  if (options.trustedProxy !== undefined && options.publicUrl === undefined) {
    throw new Error("--trusted-proxy requires --public-url");
  }
  if (options.lang !== undefined) {
    parsePairLocale(options.lang);
  }
}

export async function runWebPair(loginUrl: string, options: WebPairCliOptions = {}): Promise<void> {
  validateCliOptions(options);
  const io: TerminalIO = options.io ?? {
    input: process.stdin,
    output: process.stdout,
    env: process.env,
  };
  const interactive = isInteractivePairing(options, io);
  let locale: PairLocale =
    options.lang !== undefined ? parsePairLocale(options.lang) : detectPairLocale(io.env);
  const msg = pairMessages(locale);
  const target = await resolveLocalWebTarget(loginUrl);

  let pair: PairResult;
  if (options.lan) {
    pair = await pairLan(target, {
      interactive,
      ...(options.json ? { quiet: true } : {}),
      msg,
      io,
      ...(options.restartTimeoutMs === undefined
        ? {}
        : { restartTimeoutMs: options.restartTimeoutMs }),
      ...(options.restartPollMs === undefined ? {} : { restartPollMs: options.restartPollMs }),
    });
  } else if (options.publicUrl !== undefined) {
    pair = await pairPublicUrl(target, {
      interactive,
      ...(options.json ? { quiet: true } : {}),
      explicitUrl: options.publicUrl,
      ...(options.trustedProxy === undefined ? {} : { explicitTrustedProxy: options.trustedProxy }),
      msg,
      io,
      ...(options.restartTimeoutMs === undefined
        ? {}
        : { restartTimeoutMs: options.restartTimeoutMs }),
      ...(options.restartPollMs === undefined ? {} : { restartPollMs: options.restartPollMs }),
    });
  } else if (options.relay !== undefined) {
    pair = interactive
      ? await pairExplicitRelayInteractive(target, options.relay, locale, msg, io)
      : { ...(await callRelayPair(target, options.relay)), mode: "self-hosted-relay" };
  } else if (interactive) {
    const outcome = await runInteractiveWizard(target, options, io);
    pair = outcome.pair;
    locale = outcome.locale;
  } else {
    pair = await callRelayPair(target, undefined);
  }

  const output = await formatPairingOutput(pair, {
    json: Boolean(options.json),
    locale,
    io,
  });
  await writeStdout(io.output, `${output}\n`);
}

export async function printWebPair(
  loginUrl: string,
  controlHost: string | undefined,
  json: boolean,
): Promise<void> {
  await runWebPair(loginUrl, {
    ...(controlHost === undefined ? {} : { relay: controlHost }),
    json,
  });
}
