import {
  networkProxySetParamsSchema,
  networkProxyUrlSchema,
  type NetworkProxySettings,
} from "@codexhost/shared-contracts";
import type { NetworkProxyClient } from "../network-proxy-client.js";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import { createPreferenceGroup, createPreferenceItem, preferenceId } from "./preference-ui.js";

const INPUT_CLASS =
  "h-8 w-[260px] max-w-full min-w-0 shrink-0 rounded-[8px] border-0 px-2.5 pointer-coarse:h-11 max-sm:w-full " +
  "bg-settings-control-fill text-[13px] leading-5 text-settings-text shadow-settings-control placeholder:text-settings-subtle max-sm:text-base pointer-coarse:text-base " +
  "transition-shadow hover:shadow-settings-control-hover focus:outline-2 focus:outline-settings-focus aria-invalid:outline-2 aria-invalid:outline-settings-danger disabled:opacity-50";

/** The saved application proxy; `getClient` may return a client of a Host without this method. */
export function mountNetworkProxyControls(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => Partial<NetworkProxyClient> | null,
): void {
  const { content, signal } = context;
  const client = getClient();
  if (!client?.getNetworkProxy || !client.setNetworkProxy) return;
  const document = content.ownerDocument;
  const copy = messages.networkProxy;
  const { group, card } = createPreferenceGroup(document, copy.sectionTitle);
  const form = document.createElement("form");
  form.noValidate = true;
  card.append(form);

  const row = (input: {
    title: string;
    description: string;
    invalid: string;
    placeholder: string;
    help?: { label: string; lines: readonly string[] };
  }) => {
    const id = preferenceId("network-proxy");
    const { item, description } = createPreferenceItem(document, { ...input, controlId: id });
    item.classList.add("max-sm:flex-col", "max-sm:items-stretch");
    const control = document.createElement("input");
    control.type = "text";
    control.id = id;
    control.autocomplete = "off";
    control.spellcheck = false;
    control.placeholder = input.placeholder;
    control.disabled = true;
    control.className = INPUT_CLASS;
    control.setAttribute("aria-describedby", description.id);
    const setInvalid = (invalid: boolean): void => {
      control.setAttribute("aria-invalid", String(invalid));
      description.dataset.invalid = String(invalid);
      description.textContent = invalid ? input.invalid : input.description;
    };
    control.addEventListener("input", () => setInvalid(false));
    item.append(control);
    form.append(item);
    return { control, setInvalid };
  };
  const address = row({
    title: copy.addressTitle,
    description: copy.addressDescription,
    invalid: copy.addressInvalid,
    placeholder: "http://127.0.0.1:7890",
    help: { label: copy.helpLabel, lines: copy.helpLines },
  });
  const bypass = row({
    title: copy.bypassTitle,
    description: copy.bypassDescription,
    invalid: copy.bypassInvalid,
    placeholder: "*.corp.example, 10.0.0.0/8",
  });

  const footer = document.createElement("div");
  footer.className =
    "relative flex min-h-[56px] items-center justify-between gap-4 px-4 py-3 before:pointer-events-none before:absolute before:top-0 before:right-4 before:left-4 before:h-px before:bg-settings-divider";
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.className =
    "min-w-0 text-xs leading-[18px] break-words text-settings-muted data-[tone=error]:text-settings-danger";
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "settings-command-button settings-command-button--tinted";
  save.textContent = copy.save;
  save.disabled = true;
  footer.append(status, save);
  form.append(footer);
  content.append(group);

  const setBusy = (busy: boolean): void => {
    for (const control of [address.control, bypass.control, save]) control.disabled = busy;
  };
  const showStatus = (text: string, tone: "neutral" | "error" = "neutral"): void => {
    status.textContent = text;
    status.dataset.tone = tone;
  };
  const fill = ({ proxyUrl, bypassList }: NetworkProxySettings): void => {
    address.control.value = proxyUrl ?? "";
    bypass.control.value = bypassList.join(", ");
  };
  const describeEffective = (settings: NetworkProxySettings): string => {
    const { effectiveProxySource, effectiveProxyUrl } = settings;
    if (!effectiveProxySource) return "";
    switch (effectiveProxySource) {
      case "app":
        return effectiveProxyUrl ? copy.effectiveApp(effectiveProxyUrl) : "";
      case "system":
        return copy.effectiveSystem(effectiveProxyUrl);
      case "env":
        return copy.effectiveEnv(effectiveProxyUrl);
      case "direct":
        return copy.effectiveDirect;
    }
  };
  const describe = (settings: NetworkProxySettings): string => {
    const { proxyUrl, appliedProxyUrl } = settings;
    if (proxyUrl && proxyUrl === appliedProxyUrl) {
      return settings.bypassList.join() === settings.appliedBypassList.join()
        ? copy.applied(appliedProxyUrl)
        : copy.bypassPending(appliedProxyUrl);
    }
    if (appliedProxyUrl) return copy.stillApplied(appliedProxyUrl);
    if (proxyUrl) return copy.notApplied;
    return describeEffective(settings);
  };

  void client.getNetworkProxy().then(
    (settings) => {
      if (signal.aborted) return;
      fill(settings);
      showStatus(describe(settings));
      setBusy(false);
    },
    (error: unknown) => {
      if (error instanceof RendererMethodUnavailableError) return group.remove();
      // Stay read-only: saving over a value that could not be read would discard it.
      if (!signal.aborted) showStatus(copy.failed, "error");
    },
  );

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const proxyUrl = address.control.value.trim() || null;
    const bypassList = bypass.control.value.split(/[\s,;]+/u).filter(Boolean);
    const addressValid = proxyUrl === null || networkProxyUrlSchema.safeParse(proxyUrl).success;
    const parsed = networkProxySetParamsSchema.safeParse({
      proxyUrl: addressValid ? proxyUrl : null,
      bypassList,
    });
    address.setInvalid(!addressValid);
    bypass.setInvalid(!parsed.success);
    if (!addressValid) return address.control.focus();
    if (!parsed.success) return bypass.control.focus();
    setBusy(true);
    void client.setNetworkProxy!(parsed.data)
      .then(
        (settings) => {
          if (signal.aborted) return;
          fill(settings);
          showStatus(settings.proxyUrl ? copy.saved : copy.cleared);
        },
        () => {
          if (!signal.aborted) showStatus(copy.failed, "error");
        },
      )
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
  });
}
