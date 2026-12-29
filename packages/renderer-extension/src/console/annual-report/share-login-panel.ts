import { h } from "../dom.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";

export interface AnnualSharePendingLogin {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresAt: string;
}

export interface AnnualShareAccountStatus {
  readonly state: "signed-out" | "signing-in" | "signed-in";
  readonly pendingDeviceCode?: AnnualSharePendingLogin | null;
  readonly lastError?: string | null;
}

export interface InlineAccountLoginTransport {
  readonly startAccountLogin?: (signal?: AbortSignal) => Promise<AnnualSharePendingLogin>;
  readonly cancelAccountLogin?: (signal?: AbortSignal) => Promise<void>;
  readonly getAccountStatus?: (signal?: AbortSignal) => Promise<AnnualShareAccountStatus>;
}

export interface InlineAccountLoginController {
  readonly isSupported: boolean;
  readonly getPending: () => AnnualSharePendingLogin | null;
  readonly isBusy: () => boolean;
  readonly start: () => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly openUrl: (url: string) => void;
  readonly dispose: () => void;
}

export function createInlineAccountLoginController(options: {
  readonly transport: InlineAccountLoginTransport;
  readonly signal: AbortSignal;
  readonly onRender: () => void;
  readonly onError: (message: string | null) => void;
  readonly onSignedIn: () => void;
}): InlineAccountLoginController {
  const { transport, signal, onRender, onError, onSignedIn } = options;
  let pending: AnnualSharePendingLogin | null = null;
  let busy = false;
  let pollTimer: number | undefined;
  let disposed = false;

  const stopPolling = (): void => {
    if (pollTimer !== undefined) {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const openUrl = (url: string): void => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      // Ignore popup restrictions; the verification code remains visible inline.
    }
  };

  const schedulePoll = (): void => {
    stopPolling();
    if (disposed || signal.aborted || !pending || !transport.getAccountStatus) return;
    pollTimer = window.setTimeout(() => {
      pollTimer = undefined;
      if (disposed || signal.aborted || !pending || !transport.getAccountStatus) return;
      void transport
        .getAccountStatus(signal)
        .then((acct) => {
          if (disposed || signal.aborted) return;
          if (acct.state === "signed-in") {
            pending = null;
            stopPolling();
            onError(null);
            onSignedIn();
            return;
          }
          if (acct.state === "signed-out") {
            pending = null;
            stopPolling();
            if (acct.lastError) onError(acct.lastError);
            onRender();
            return;
          }
          if (acct.pendingDeviceCode) pending = acct.pendingDeviceCode;
          schedulePoll();
        })
        .catch(() => {
          if (!disposed && !signal.aborted && pending) schedulePoll();
        });
    }, 1_500);
  };

  const start = async (): Promise<void> => {
    if (busy || disposed || !transport.startAccountLogin) return;
    busy = true;
    onError(null);
    onRender();

    const isDesktopShell =
      typeof window !== "undefined" &&
      Boolean((window as unknown as { __codexhostWindows?: unknown }).__codexhostWindows);
    let preopenedTab: Window | null = null;
    if (typeof window !== "undefined" && !isDesktopShell) {
      try {
        preopenedTab = window.open("", "_blank");
      } catch {
        preopenedTab = null;
      }
    }

    try {
      const next = await transport.startAccountLogin(signal);
      if (disposed || signal.aborted) {
        if (preopenedTab && !preopenedTab.closed) preopenedTab.close();
        return;
      }
      pending = next;
      if (preopenedTab && !preopenedTab.closed) {
        try {
          preopenedTab.opener = null;
          preopenedTab.location.replace(next.verificationUriComplete);
        } catch {
          openUrl(next.verificationUriComplete);
        }
      } else {
        openUrl(next.verificationUriComplete);
      }
      schedulePoll();
    } catch (err) {
      if (preopenedTab && !preopenedTab.closed) {
        try {
          preopenedTab.close();
        } catch {
          // Ignore close errors on already-closed popups.
        }
      }
      if (!disposed) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!disposed) {
        busy = false;
        onRender();
      }
    }
  };

  const cancel = async (): Promise<void> => {
    if (busy || disposed) return;
    stopPolling();
    busy = true;
    onError(null);
    onRender();
    try {
      await transport.cancelAccountLogin?.(signal);
      pending = null;
    } catch (err) {
      if (!disposed) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!disposed) {
        busy = false;
        onRender();
      }
    }
  };

  return {
    isSupported: Boolean(transport.startAccountLogin),
    getPending: () => pending,
    isBusy: () => busy,
    start,
    cancel,
    openUrl,
    dispose: () => {
      disposed = true;
      stopPolling();
    },
  };
}

export interface RenderInlineLoginSetupOptions {
  readonly document: Document;
  readonly zh: boolean;
  readonly baseDomain: string;
  readonly fixedPath: string;
  readonly pendingLogin: AnnualSharePendingLogin | null;
  readonly authBusy: boolean;
  readonly onStartLogin: () => void;
  readonly onCancelLogin: () => void;
  readonly onReopenAuthUrl: (url: string) => void;
  readonly createCopyButton: (
    text: string,
    idleLabel: string,
    copiedLabel: string,
  ) => HTMLButtonElement;
}

/**
 * Renders the inline 2-step quick-setup card inside the Annual Journal Share Modal
 * so unauthenticated users can sign in and claim their personal domain in one flow
 * without ever leaving the modal to hunt through Settings.
 */
export function renderInlineLoginSetupCard(options: RenderInlineLoginSetupOptions): HTMLElement {
  const {
    document,
    zh,
    baseDomain,
    fixedPath,
    pendingLogin,
    authBusy,
    onStartLogin,
    onCancelLogin,
    onReopenAuthUrl,
    createCopyButton,
  } = options;

  const steps = h(
    document,
    "div",
    { className: "ar-setup-steps", "aria-label": zh ? "快速配置步骤" : "Quick setup steps" },
    h(
      document,
      "div",
      { className: "ar-setup-step is-active" },
      h(document, "span", { className: "ar-setup-step__num" }, "1"),
      h(document, "span", {}, zh ? "一键登录" : "Sign in"),
    ),
    h(document, "span", { className: "ar-setup-steps__line", "aria-hidden": "true" }),
    h(
      document,
      "div",
      { className: "ar-setup-step" },
      h(document, "span", { className: "ar-setup-step__num" }, "2"),
      h(document, "span", {}, zh ? "命名专属域名" : "Claim domain"),
    ),
  );

  const previewUrl = h(
    document,
    "div",
    { className: "ar-domain-preview" },
    h(
      document,
      "div",
      { className: "ar-domain-preview__kicker" },
      h(document, "span", {}, zh ? "免费解锁个人专属地址" : "Unlock your personal share link"),
      h(
        document,
        "span",
        { className: "ar-domain-preview__tag" },
        zh ? "免费 · 30 天" : "Free · 30d",
      ),
    ),
    h(
      document,
      "div",
      { className: "ar-domain-preview__url" },
      h(document, "span", { className: "ar-domain-preview__muted" }, "https://"),
      h(document, "span", { className: "ar-domain-preview__slug" }, zh ? "your-name" : "your-name"),
      h(
        document,
        "span",
        { className: "ar-domain-preview__muted" },
        `.${baseDomain}/${fixedPath}/`,
      ),
    ),
  );

  if (pendingLogin) {
    const reopenBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-share-ghost-btn",
        disabled: authBusy,
        "data-annual-share-reopen-auth": "true",
      },
      createRendererSettingsIcon("external-link", 13),
      h(document, "span", {}, zh ? "打开授权页" : "Open Auth Page"),
    );
    reopenBtn.addEventListener("click", () =>
      onReopenAuthUrl(pendingLogin.verificationUriComplete),
    );

    const cancelBtn = h(
      document,
      "button",
      {
        type: "button",
        className: "ar-share-link-btn",
        disabled: authBusy,
        "data-annual-share-cancel-login": "true",
      },
      zh ? "取消" : "Cancel",
    );
    cancelBtn.addEventListener("click", onCancelLogin);

    const verifyCard = h(
      document,
      "div",
      { className: "ar-login-verify", "data-annual-share-login-pending": "true" },
      h(
        document,
        "div",
        { className: "ar-login-verify__top" },
        h(
          document,
          "span",
          { className: "ar-login-verify__label" },
          zh ? "在浏览器中核对验证码完成授权" : "Confirm this code in your browser",
        ),
        createCopyButton(pendingLogin.userCode, zh ? "复制" : "Copy", zh ? "已复制" : "Copied"),
      ),
      h(
        document,
        "div",
        {
          className: "ar-login-verify__code",
          "data-annual-share-user-code": pendingLogin.userCode,
        },
        pendingLogin.userCode,
      ),
      h(
        document,
        "div",
        { className: "ar-login-verify__status" },
        h(document, "span", { className: "ar-pulse-dot", "aria-hidden": "true" }),
        h(
          document,
          "span",
          {},
          zh
            ? "等待浏览器授权中，完成后将自动进入专属域名命名…"
            : "Waiting for browser sign-in — you'll go straight to domain setup…",
        ),
      ),
      h(document, "div", { className: "ar-login-verify__actions" }, reopenBtn, cancelBtn),
    );

    return h(document, "div", { className: "ar-setup-panel" }, steps, verifyCard);
  }

  const loginBtn = h(
    document,
    "button",
    {
      type: "button",
      className: "ar-share-primary-btn",
      disabled: authBusy,
      "data-annual-share-login": "true",
    },
    createRendererSettingsIcon("sparkles", 15),
    h(
      document,
      "span",
      {},
      authBusy
        ? zh
          ? "正在拉起登录…"
          : "Starting sign-in…"
        : zh
          ? "一键登录并领取专属域名"
          : "Sign In & Claim Personal Domain",
    ),
  );
  loginBtn.addEventListener("click", onStartLogin);

  return h(document, "div", { className: "ar-setup-panel" }, steps, previewUrl, loginBtn);
}
