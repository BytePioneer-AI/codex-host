/**
 * Real-time interactive SSH authentication modal (`host-key`, `password`, `passphrase`, `otp`,
 * `generic`) subscribed globally in `shell.overlay` so add, test, install, and reconnect flows
 * all surface OpenSSH prompts cleanly.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { remotePeersApi } from "./api.ts";
import { LockIcon } from "./RemoteHostIcon.tsx";
import { errorMessageOf } from "./RemotePeerPairing.tsx";
import type {
  RemotePeerSshAuthPromptEvent,
  RemotePeerSshAuthPromptKind,
} from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

interface SshAuthQueueSnapshot {
  readonly queue: readonly RemotePeerSshAuthPromptEvent[];
}

/** FIFO prompt queue fed by `codexhost/remote-peers/ssh/authPrompt` Host events. */
export class RemotePeerSshAuthController {
  private snapshot: SshAuthQueueSnapshot = { queue: [] };
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SshAuthQueueSnapshot => this.snapshot;

  enqueue(prompt: RemotePeerSshAuthPromptEvent): void {
    if (this.snapshot.queue.some((item) => item.promptId === prompt.promptId)) return;
    this.snapshot = { queue: [...this.snapshot.queue, prompt] };
    this.emit();
  }

  dismiss(promptId: string): void {
    const next = this.snapshot.queue.filter((item) => item.promptId !== promptId);
    if (next.length === this.snapshot.queue.length) return;
    this.snapshot = { queue: next };
    this.emit();
  }

  clear(): void {
    if (this.snapshot.queue.length === 0) return;
    this.snapshot = { queue: [] };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface RemotePeerSshAuthModalFace {
  controller: RemotePeerSshAuthController;
}

type Props = PropsRuntime<"shell.overlay"> &
  PropsLocale<"codexhostImport"> &
  RemotePeerSshAuthModalFace;

type Translate = PropsLocale<"codexhostImport">["t"];

function titleKeyForKind(kind: RemotePeerSshAuthPromptKind): Parameters<Translate>[0] {
  switch (kind) {
    case "host-key":
      return "remotePeers.ssh.authModal.titleHostKey";
    case "password":
      return "remotePeers.ssh.authModal.titlePassword";
    case "passphrase":
      return "remotePeers.ssh.authModal.titlePassphrase";
    case "otp":
      return "remotePeers.ssh.authModal.titleOtp";
    default:
      return "remotePeers.ssh.authModal.titleGeneric";
  }
}

function placeholderKeyForKind(kind: RemotePeerSshAuthPromptKind): Parameters<Translate>[0] {
  switch (kind) {
    case "password":
      return "remotePeers.ssh.authModal.passwordPlaceholder";
    case "passphrase":
      return "remotePeers.ssh.authModal.passphrasePlaceholder";
    case "otp":
      return "remotePeers.ssh.authModal.otpPlaceholder";
    default:
      return "remotePeers.ssh.authModal.inputPlaceholder";
  }
}

export function RemotePeerSshAuthModal({ controller, t }: Props): ReactNode {
  const { queue } = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const active = queue[0] ?? null;

  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const composingRef = useRef(false);
  const inputId = useId();
  const formId = useId();

  // Clear transient secret input whenever the active prompt changes or unmounts.
  useEffect(() => {
    setValue("");
    setError(null);
    setSubmitting(false);
    composingRef.current = false;
    return () => {
      setValue("");
    };
  }, [active?.promptId]);

  if (active === null) return null;

  const isHostKey = active.kind === "host-key";
  const remainingCount = queue.length - 1;

  const sendResponse = async (
    payload: { response?: string; cancel?: boolean },
    clearSecret: boolean,
  ): Promise<void> => {
    if (submitting) return;
    const promptId = active.promptId;
    setSubmitting(true);
    setError(null);
    if (clearSecret) {
      setValue("");
    }
    try {
      await remotePeersApi.respondSshAuth({
        promptId,
        ...(active.sessionId !== undefined ? { sessionId: active.sessionId } : {}),
        ...payload,
      });
      controller.dismiss(promptId);
    } catch (cause) {
      if (payload.cancel === true) {
        // Still close locally on cancel so a stale prompt never traps the user.
        controller.dismiss(promptId);
      } else {
        setError(t("remotePeers.actionFailed", { message: errorMessageOf(cause) }));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (submitting) return;
    if (isHostKey) {
      void sendResponse({ response: "yes" }, true);
      return;
    }
    const responseText = value;
    void sendResponse({ response: responseText }, true);
  };

  const handleCancel = (): void => {
    if (submitting) return;
    void sendResponse({ cancel: true }, true);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    handleSubmit();
  };

  return (
    <Modal
      open
      onClose={handleCancel}
      title={t(titleKeyForKind(active.kind))}
      closeLabel={t("connectDevices.close")}
      className={css.sshAuthModal}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={submitting} onClick={handleCancel}>
            {t("connectDevices.cancel")}
          </Button>
          {isHostKey ? (
            <Button
              variant="primary"
              size="sm"
              disabled={submitting}
              aria-busy={submitting}
              data-modal-autofocus
              onClick={() => handleSubmit()}
            >
              {t(
                submitting
                  ? "remotePeers.ssh.authModal.submitting"
                  : "remotePeers.ssh.authModal.trustAndContinue",
              )}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              type="submit"
              form={formId}
              disabled={submitting}
              aria-busy={submitting}
            >
              {t(
                submitting
                  ? "remotePeers.ssh.authModal.submitting"
                  : "remotePeers.ssh.authModal.submit",
              )}
            </Button>
          )}
        </>
      }
    >
      <div className={css.modalForm}>
        <div className={css.sshAuthMetaRow}>
          <span className={css.sshAuthHostBadge} title={active.host}>
            <LockIcon size={11} />
            <span className={css.sshAuthHostText}>
              {t("remotePeers.ssh.authModal.hostLabel", { host: active.host })}
            </span>
          </span>
          {remainingCount > 0 && (
            <span className={css.sshAuthQueueBadge}>
              {t("remotePeers.ssh.authModal.queueCount", { count: remainingCount })}
            </span>
          )}
        </div>

        {isHostKey ? (
          <>
            <p className={css.hint}>{t("remotePeers.ssh.authModal.hostKeyWarning")}</p>
            <pre className={css.sshPromptPre}>{active.prompt}</pre>
          </>
        ) : (
          <form id={formId} className={css.modalForm} onSubmit={handleSubmit}>
            <pre className={css.sshPromptPre}>{active.prompt}</pre>
            <div className={css.field}>
              <label htmlFor={inputId} className={css.srOnly}>
                {t(titleKeyForKind(active.kind))}
              </label>
              <input
                id={inputId}
                type={active.echo ? "text" : "password"}
                className={css.input}
                value={value}
                disabled={submitting}
                placeholder={t(placeholderKeyForKind(active.kind))}
                autoComplete={active.echo ? "one-time-code" : "new-password"}
                spellCheck={false}
                data-modal-autofocus
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </div>
          </form>
        )}

        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
