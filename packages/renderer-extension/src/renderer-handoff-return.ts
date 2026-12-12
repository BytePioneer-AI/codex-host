import {
  THREAD_HANDOFF_CHAIN_MAX_THREADS,
  THREAD_HANDOFF_CHAIN_METHOD,
  describeHandoffReturnIssues,
  handoffReturnConfirmation,
  handoffReturnErrorCode,
  pendingHandoffReturnSeats,
  publishedHandoffReturn,
} from "@codexhost/shared-contracts";
import type {
  HarnessPluginDescriptor,
  HostThreadId,
  ThreadHandoffChainResult,
  ThreadHandoffReturnMetadata,
  ThreadHandoffReturnErrorCode,
  ThreadHandoffReturnParams,
  ThreadHandoffReturnPreviewResult,
  ThreadHandoffReturnResult,
  ThreadInspection,
  ThreadTreeSnapshot,
} from "@codexhost/shared-contracts";

import { h } from "./console/dom.js";
import { rendererAgentLabel } from "./renderer-agent-icon.js";
import { rendererHarnessMessages } from "./renderer-harness-localization.js";
import {
  createChevronIcon,
  createHandoffDividerElement,
  ensureRendererHandoffStyle,
  HANDOFF_RETURN_ATTRIBUTE,
} from "./renderer-handoff-view.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import { createRendererReadRetry, isUnsupportedMethod } from "./renderer-request-sender.js";
import type { RendererSettingsLocale } from "./settings/localization.js";

function action(
  document: Document,
  label: string,
  click: () => void,
  options: { primary?: boolean; name?: string } = {},
) {
  const button = h(
    document,
    "button",
    {
      type: "button",
      ...(options.name && { name: options.name }),
      className: options.primary
        ? "codexhost-handoff-btn codexhost-handoff-btn--primary"
        : "codexhost-handoff-btn",
    },
    label,
  );
  button.addEventListener("click", click);
  return button;
}

function confirmReturn(input: {
  document: Document;
  client: RendererModelClient;
  sourceThreadId: HostThreadId;
  targetThreadId: HostThreadId;
  locale: RendererSettingsLocale;
  complete(result: ThreadHandoffReturnResult): void;
  published(request: ThreadHandoffReturnParams): void;
}): HTMLDialogElement {
  const { document, client, sourceThreadId, targetThreadId } = input;
  const text = rendererHarnessMessages(input.locale);
  const stats = h(document, "p", { role: "status" }, text.handbackLoading);
  const preview = h(document, "pre", { className: "codexhost-handoff-preview", hidden: true });
  const rebind = h(document, "input", { type: "checkbox", checked: true });
  const seat = h(document, "label", { hidden: true }, rebind, " ", text.handbackRebind);
  const watches = h(document, "input", { type: "checkbox", checked: true });
  const error = h(document, "p", {
    className: "codexhost-handoff-error",
    role: "alert",
    hidden: true,
  });
  const dialog = h(document, "dialog", {
    className: "codexhost-handoff-detail codexhost-handback-dialog",
    "aria-label": text.handbackAction,
    [HANDOFF_RETURN_ATTRIBUTE]: "dialog",
  });
  let staged: ThreadHandoffReturnPreviewResult | undefined;
  let revision = 0;
  let submitting = false;
  const showError = (cause: unknown) => {
    const code = handoffReturnErrorCode(
      typeof cause === "object" && cause !== null && "data" in cause ? cause.data : undefined,
    );
    error.textContent = text.handbackErrors[code ?? "unknown"];
    error.hidden = false;
    retry.hidden = false;
  };
  const params = () => ({
    sourceThreadId,
    targetThreadId,
    ...(watches.checked ? { rebindWatches: true } : {}),
  });
  const cancel = action(document, text.handoffCancel, () => dialog.close());
  const confirm = action(
    document,
    text.handbackConfirm,
    () => {
      if (!dialog.isConnected || !staged || submitting) return;
      submitting = true;
      confirm.disabled = cancel.disabled = rebind.disabled = watches.disabled = true;
      error.hidden = true;
      retry.hidden = true;
      const request = { ...params(), ...handoffReturnConfirmation(staged, rebind.checked) };
      void client.returnHandoff(request).then(
        (result) => {
          dialog.remove();
          input.complete(result);
        },
        (cause: unknown) => {
          if (
            publishedHandoffReturn(
              typeof cause === "object" && cause !== null && "data" in cause
                ? cause.data
                : undefined,
            )
          ) {
            dialog.remove();
            input.published(request);
            return;
          }
          if (!dialog.isConnected) return;
          submitting = false;
          cancel.disabled = false;
          showError(cause);
          readPreview();
        },
      );
    },
    { primary: true },
  );
  const readPreview = () => {
    const current = ++revision;
    staged = undefined;
    confirm.disabled = true;
    stats.textContent = text.handbackLoading;
    stats.hidden = false;
    seat.hidden = true;
    preview.hidden = true;
    void client.previewHandoffReturn(params()).then(
      (result) => {
        if (!dialog.isConnected || current !== revision) return;
        staged = result;
        stats.textContent = text.handbackTurns(
          result.handoffReturn.includedTurns,
          result.handoffReturn.omittedTurns,
          result.legCount,
        );
        preview.textContent = result.handoffReturn.preview;
        preview.hidden = false;
        const pendingSeats = pendingHandoffReturnSeats(result);
        seat.hidden = !result.canRebindGroupMembers && pendingSeats === undefined;
        rebind.checked = pendingSeats ?? rebind.checked;
        rebind.disabled = pendingSeats !== undefined;
        watches.checked = result.pendingRebindWatches ?? watches.checked;
        watches.disabled = result.pendingRebindWatches !== undefined;
        confirm.disabled = false;
      },
      (cause: unknown) => {
        if (!dialog.isConnected || current !== revision) return;
        watches.disabled = false;
        stats.hidden = true;
        showError(cause);
      },
    );
  };
  watches.addEventListener("change", () => {
    error.hidden = true;
    retry.hidden = true;
    readPreview();
  });
  const retry = action(document, text.handbackRetry, () => {
    retry.hidden = error.hidden = true;
    readPreview();
  });
  retry.hidden = true;
  dialog.addEventListener("cancel", (event) => {
    if (submitting) event.preventDefault();
  });
  dialog.addEventListener("close", () => dialog.remove());
  dialog.append(
    h(document, "strong", {}, text.handbackAction),
    stats,
    preview,
    seat,
    h(document, "label", {}, watches, " ", text.handbackRebindWatches),
    error,
    retry,
    h(document, "div", { className: "codexhost-handoff-popover-actions" }, cancel, confirm),
  );
  document.body.append(dialog);
  dialog.showModal();
  readPreview();
  return dialog;
}

/** Bound to the same composer route as forward handoff. The watch supplies names and changes;
 * C4 determines the head even when the sidebar snapshot is truncated. */
export function watchRendererHandoffReturn(input: {
  document: Document;
  client: RendererModelClient;
  threadId: HostThreadId;
  getLocale(): RendererSettingsLocale;
  plugins(): readonly HarnessPluginDescriptor[];
  openThread(id: HostThreadId): void;
}) {
  const { document, client, threadId } = input;
  const panel = h(document, "div", {
    [HANDOFF_RETURN_ATTRIBUTE]: "panel",
  });
  let composer: Element | null = null;
  let dialog: HTMLDialogElement | undefined;
  let tree: ThreadTreeSnapshot | undefined;
  let edgeKey: string | undefined;
  let head: HostThreadId | undefined;
  let headInfo: ThreadInspection | undefined;
  let sentTo: HostThreadId | undefined;
  let received: ThreadHandoffReturnMetadata | undefined;
  let submitted: ThreadHandoffReturnResult | undefined;
  let unfinished: ThreadHandoffReturnParams | undefined;
  let resuming = false;
  let resumeError: ThreadHandoffReturnErrorCode | "unknown" | undefined;
  let disposed = false;
  let generation = 0;
  const retry = createRendererReadRetry();
  let unsupported = false;
  let rendered = "";

  const draw = () => {
    if (disposed) return;
    if (!head && !sentTo && !received && !unfinished) {
      panel.remove();
      rendered = "";
      return;
    }
    const locale = input.getLocale();
    const text = rendererHarnessMessages(locale);
    const title = (id: HostThreadId) => tree?.nodes[id]?.title ?? text.handbackUntitled;
    const harness =
      headInfo?.owner === "codex"
        ? "codex"
        : (headInfo?.harnessId ?? (head && tree?.nodes[head]?.harnessId));
    const plugins = input.plugins();
    const agent = harness
      ? rendererAgentLabel(
          harness,
          plugins.find((plugin) => plugin.id === harness),
        )
      : "";
    const model = headInfo?.resolvedModelLabel ?? headInfo?.effectiveModel?.id;
    const detail = [agent, model].filter(Boolean).join(" · ");
    const { reboundWatches, inFlightWatches, watchRebindFailures, groupRebindFailures } =
      submitted &&
      submitted.handoffReturn.createdAtMs === received?.createdAtMs &&
      submitted.handoffReturn.sourceThreadId === received.sourceThreadId
        ? submitted
        : {};
    const issues = describeHandoffReturnIssues(
      { inFlightWatches, watchRebindFailures, groupRebindFailures },
      (reason) => text.handbackIssueReasons[reason],
    );
    const status =
      reboundWatches || inFlightWatches || watchRebindFailures
        ? text.handbackWatchResult(
            reboundWatches?.length ?? 0,
            inFlightWatches?.length ?? 0,
            watchRebindFailures?.length ?? 0,
          )
        : issues.groups.length
          ? text.handbackRebind
          : "";
    const watchDetails = [...issues.inFlight, ...issues.watches, ...issues.groups];
    const signature = JSON.stringify([
      locale,
      head,
      head && title(head),
      detail,
      sentTo,
      sentTo && title(sentTo),
      received?.createdAtMs,
      received?.sourceThreadId,
      status,
      watchDetails,
      Boolean(unfinished),
      resuming,
      resumeError,
    ]);
    if (signature !== rendered) {
      rendered = signature;
      ensureRendererHandoffStyle(document);
      const expanded = panel.querySelector("button[aria-expanded=true]") !== null;
      const outcomesOpen = panel.querySelector("details")?.open ?? false;
      const focusAction = panel.querySelector<HTMLButtonElement>(
        ".codexhost-handback-banner button:focus",
      )?.name;
      panel.replaceChildren();
      if (received)
        panel.append(
          createHandoffDividerElement({
            ownerDocument: document,
            handoff: received,
            plugins,
            locale,
            initiallyExpanded: expanded,
            onOpenSourceThread: input.openThread,
          }),
        );
      if (sentTo) {
        const target = sentTo;
        panel.append(
          action(document, text.handbackSent(title(target)), () => input.openThread(target)),
        );
      }
      if (head) {
        const source = head;
        panel.append(
          h(
            document,
            "div",
            { className: "codexhost-handoff-detail codexhost-handback-banner" },
            h(document, "span", {}, text.handbackBanner(title(source), detail)),
            action(document, text.handbackOpen, () => input.openThread(source), { name: "open" }),
            action(
              document,
              text.handbackAction,
              () => {
                if (dialog?.isConnected) return;
                dialog = confirmReturn({
                  document,
                  client,
                  locale,
                  sourceThreadId: source,
                  targetThreadId: threadId,
                  complete,
                  published(request) {
                    if (disposed) return;
                    unfinished = request;
                    resumeError = undefined;
                    draw();
                    refresh();
                  },
                });
              },
              { name: "handback" },
            ),
          ),
        );
      }
      if (status) {
        const summary = h(document, "span", { role: "status" }, status);
        if (watchDetails.length) {
          const toggle = h(
            document,
            "summary",
            {
              className: "codexhost-handoff-divider-button",
              "aria-expanded": String(outcomesOpen),
            },
            summary,
            createChevronIcon(document),
          );
          const details = h(
            document,
            "details",
            { open: outcomesOpen },
            toggle,
            h(document, "ul", {}, ...watchDetails.map((row) => h(document, "li", {}, row))),
          );
          details.addEventListener("toggle", () =>
            toggle.setAttribute("aria-expanded", String(details.open)),
          );
          panel.append(details);
        } else {
          panel.append(summary);
        }
      }
      if (unfinished) {
        const button = action(document, text.handbackResume, resume);
        const dismiss = action(document, text.handbackDismiss, () => {
          unfinished = undefined;
          resumeError = undefined;
          draw();
        });
        button.disabled = dismiss.disabled = resuming;
        panel.append(
          h(
            document,
            "div",
            { className: "codexhost-handoff-detail" },
            h(document, "span", { role: "status" }, text.handbackPublished),
            button,
            dismiss,
          ),
        );
        if (resumeError)
          panel.append(h(document, "p", { role: "alert" }, text.handbackErrors[resumeError]));
      }
      if (focusAction)
        [...panel.querySelectorAll<HTMLButtonElement>(".codexhost-handback-banner button")]
          .find((button) => button.name === focusAction)
          ?.focus({ preventScroll: true });
    }
    if (composer?.isConnected && panel.nextElementSibling !== composer) composer.before(panel);
  };

  const complete = (result: ThreadHandoffReturnResult) => {
    if (disposed) return;
    if (head === result.handoffReturn.sourceThreadId) head = undefined;
    unfinished = undefined;
    resumeError = undefined;
    resuming = false;
    received = result.handoffReturn;
    submitted = result;
    draw();
    refresh();
  };
  const resume = () => {
    if (!unfinished || resuming || disposed) return;
    resuming = true;
    resumeError = undefined;
    draw();
    void client.returnHandoff(unfinished).then(complete, (cause: unknown) => {
      if (disposed) return;
      const data =
        typeof cause === "object" && cause !== null && "data" in cause ? cause.data : undefined;
      resuming = false;
      if (!publishedHandoffReturn(data)) resumeError = handoffReturnErrorCode(data) ?? "unknown";
      draw();
    });
  };

  const read = async () => {
    if (disposed || unsupported) return;
    const version = ++generation;
    let chain: ThreadHandoffChainResult;
    try {
      chain = await client.readHandoffChain({ threadId });
    } catch (error) {
      if (disposed || version !== generation) return;
      unsupported = isUnsupportedMethod(error, THREAD_HANDOFF_CHAIN_METHOD);
      if (!unsupported) retry.schedule(read);
      return;
    }
    if (disposed || version !== generation) return;
    const next = chain.headThreadId === threadId ? undefined : chain.headThreadId;
    if (head !== next) {
      dialog?.remove();
      head = next;
      headInfo = undefined;
      draw();
    }
    const needsReceipt =
      chain.threads.length === THREAD_HANDOFF_CHAIN_MAX_THREADS ||
      tree?.handoffReturns?.[threadId] !== undefined ||
      chain.links.some((link) => link.kind === "return" && link.targetThreadId === threadId);
    let incomplete = false;
    const inspect = (id: HostThreadId) =>
      client.inspectThread({ threadId: id }).catch((error: unknown) => {
        if (!isUnsupportedMethod(error, "codexhost/thread/inspect")) incomplete = true;
        return undefined;
      });
    const [agent, receipt] = await Promise.all([
      next ? inspect(next) : undefined,
      needsReceipt ? inspect(threadId) : undefined,
    ]);
    if (disposed || version !== generation) return;
    const sent = chain.links
      .filter((link) => link.kind === "return" && link.sourceThreadId === threadId)
      .reverse()
      .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
    headInfo = agent ?? headInfo;
    sentTo = sent?.targetThreadId;
    received = receipt?.handoffReturn ?? (needsReceipt ? received : undefined);
    draw();
    if (incomplete) retry.schedule(read);
    else retry.reset();
  };
  const refresh = () => {
    retry.reset();
    void read();
  };

  const unsubscribe = client.watchThreadTree?.((snapshot) => {
    if (disposed) return;
    tree = snapshot;
    const signature = JSON.stringify([snapshot.handoffs, snapshot.handoffReturns]);
    if (edgeKey !== signature) {
      edgeKey = signature;
      refresh();
    }
    draw();
  });
  if (edgeKey === undefined) void read();
  return {
    mount(anchor: Element) {
      composer = anchor;
      draw();
    },
    dispose() {
      disposed = true;
      retry.reset();
      unsubscribe?.();
      dialog?.remove();
      panel.remove();
    },
  };
}
