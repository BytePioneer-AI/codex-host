import { THREAD_HANDOFF_CHAIN_METHOD } from "@codexhost/shared-contracts";
import type {
  HarnessPluginDescriptor,
  HostThreadId,
  ThreadHandoffChainResult,
  ThreadHandoffReturnMetadata,
  ThreadHandoffReturnPreviewResult,
  ThreadHandoffReturnResult,
  ThreadInspection,
  ThreadTreeSnapshot,
} from "@codexhost/shared-contracts";

import { h } from "./console/dom.js";
import { rendererAgentLabel } from "./renderer-agent-icon.js";
import { rendererHarnessMessages } from "./renderer-harness-localization.js";
import {
  createHandoffDividerElement,
  ensureRendererHandoffStyle,
  HANDOFF_RETURN_ATTRIBUTE,
} from "./renderer-handoff-view.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import { createRendererReadRetry, isUnsupportedMethod } from "./renderer-request-sender.js";
import type { RendererSettingsLocale } from "./settings/localization.js";

function action(document: Document, label: string, click: () => void, primary = false) {
  const button = h(
    document,
    "button",
    {
      type: "button",
      className: primary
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
    error.textContent = cause instanceof Error ? cause.message : String(cause);
    error.hidden = false;
  };
  const params = () => ({
    sourceThreadId,
    targetThreadId,
    ...(watches.checked ? { rebindWatches: true } : {}),
  });
  const cancel = action(document, text.handoffCancel, () => dialog.remove());
  const confirm = action(
    document,
    text.handbackConfirm,
    () => {
      if (!staged || submitting) return;
      submitting = true;
      confirm.disabled = cancel.disabled = watches.disabled = true;
      error.hidden = true;
      void client
        .returnHandoff({
          ...params(),
          ...(staged.lastTurnId ? { lastTurnId: staged.lastTurnId } : {}),
          rebindGroupMembers: staged.canRebindGroupMembers && rebind.checked,
        })
        .then(
          (result) => {
            if (!dialog.isConnected) return;
            dialog.remove();
            input.complete(result);
          },
          (cause: unknown) => {
            if (!dialog.isConnected) return;
            submitting = false;
            cancel.disabled = false;
            showError(cause);
            readPreview();
          },
        );
    },
    true,
  );
  const readPreview = () => {
    const current = ++revision;
    staged = undefined;
    confirm.disabled = true;
    stats.textContent = text.handbackLoading;
    stats.hidden = false;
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
        seat.hidden = !result.canRebindGroupMembers;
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
    readPreview();
  });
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
  let disposed = false;
  let generation = 0;
  const retry = createRendererReadRetry();
  let unsupported = false;
  let rendered = "";

  const draw = () => {
    if (disposed) return;
    if (!head && !sentTo && !received) {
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
    const status = [
      reboundWatches || inFlightWatches || watchRebindFailures
        ? text.handbackWatchResult(
            reboundWatches?.length ?? 0,
            inFlightWatches?.length ?? 0,
            watchRebindFailures?.length ?? 0,
          )
        : undefined,
      ...(groupRebindFailures ?? []).map((failure) => failure.message),
    ]
      .filter(Boolean)
      .join("\n");
    const watchDetails = [
      ...(inFlightWatches ?? []).map(({ id, reason }) => [text.handbackWatchInFlight, id, reason]),
      ...(watchRebindFailures ?? []).map(({ id, threadId, message }) => [
        text.handbackWatchFailed,
        id ?? threadId,
        message,
      ]),
    ].map((parts) => parts.filter(Boolean).join(" · "));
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
    ]);
    if (signature !== rendered) {
      rendered = signature;
      ensureRendererHandoffStyle(document);
      const expanded = panel.querySelector("[aria-expanded=true]") !== null;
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
            action(document, text.handbackOpen, () => input.openThread(source)),
            action(document, text.handbackAction, () => {
              if (dialog?.isConnected) return;
              dialog = confirmReturn({
                document,
                client,
                locale,
                sourceThreadId: source,
                targetThreadId: threadId,
                complete(result) {
                  head = undefined;
                  received = result.handoffReturn;
                  submitted = result;
                  draw();
                  refresh();
                },
              });
            }),
          ),
        );
      }
      if (status) {
        const summary = h(document, "span", { role: "status" }, status);
        if (watchDetails.length) {
          panel.append(
            h(
              document,
              "details",
              {},
              h(document, "summary", {}, summary),
              h(document, "ul", {}, ...watchDetails.map((row) => h(document, "li", {}, row))),
            ),
          );
        } else {
          panel.append(summary);
        }
      }
    }
    if (composer?.isConnected && panel.nextElementSibling !== composer) composer.before(panel);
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
    const needsReceipt =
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
    headInfo = agent ?? (head === next ? headInfo : undefined);
    head = next;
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
