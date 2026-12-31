/** SSH remote peer connection fields, test feedback, and focused remote setup view. */
import { useId, type ReactNode, type Ref } from "react";
import { CloseIcon, DangerCircleIcon, DownloadMinimalisticIcon } from "@solar-icons/react/linear";
import type { RemotePeerColor } from "@codexhost/shared-contracts";
import {
  Checkbox,
  SelectField,
  settingsControlStyles,
  StateDot,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate } from "./RemotePeerPairing.tsx";
import type { RemotePeerSshConfigHost, RemotePeerSshTestResult } from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

export type SshSetupIntent = "add" | "edit" | "test";
export type SshSetupPhase = "confirm" | "installing" | "connecting" | "error";

export interface SshSetupStepState {
  outdated: boolean;
  intent: SshSetupIntent;
  phase: SshSetupPhase;
  installedVersion?: string;
  failedStep?: "install" | "connect";
  errorMessage?: string;
}

function SetupHeroIcon({ phase }: { phase: SshSetupPhase }) {
  if (phase === "installing" || phase === "connecting") {
    return <StateDot state="ongoing" size={16} inheritColor />;
  }
  if (phase === "error") {
    return <UiIcon icon={DangerCircleIcon} size={18} />;
  }
  return <UiIcon icon={DownloadMinimalisticIcon} size={18} />;
}

type StepVisualState = "pending" | "active" | "done" | "error";

function SetupStepBadge({ stepNumber, state }: { stepNumber: number; state: StepVisualState }) {
  return (
    <span className={css.sshSetupStepBadge} data-state={state} aria-hidden="true">
      {state === "done" ? (
        <CheckMarkIcon className={css.sshSetupStepCheck} />
      ) : state === "active" ? (
        <StateDot state="ongoing" size={12} inheritColor />
      ) : state === "error" ? (
        <UiIcon icon={CloseIcon} size={11} />
      ) : (
        stepNumber
      )}
    </span>
  );
}

export function RemotePeerSshSetupView({
  setup,
  displayName,
  targetEndpoint,
  color,
  t,
}: {
  setup: SshSetupStepState;
  displayName: string;
  targetEndpoint: string;
  color: RemotePeerColor;
  t: RemotePeersTranslate;
}): ReactNode {
  const isWorking = setup.phase === "installing" || setup.phase === "connecting";
  const installDone =
    setup.phase === "connecting" || (setup.phase === "error" && setup.failedStep === "connect");
  const step1State: StepVisualState =
    setup.phase === "installing"
      ? "active"
      : installDone
        ? "done"
        : setup.phase === "error" && setup.failedStep === "install"
          ? "error"
          : "pending";
  const step2State: StepVisualState =
    setup.phase === "connecting"
      ? "active"
      : setup.phase === "error" && setup.failedStep === "connect"
        ? "error"
        : "pending";

  const heroTone = setup.phase === "confirm" ? "warning" : "active";

  const heroTitle = isWorking
    ? t("remotePeers.ssh.setup.workingTitle")
    : t(setup.outdated ? "remotePeers.ssh.outdatedTitle" : "remotePeers.ssh.installRequiredTitle");

  const heroDesc = isWorking
    ? t("remotePeers.ssh.setup.workingDesc")
    : setup.intent === "add"
      ? t(
          setup.outdated
            ? "remotePeers.ssh.setup.descOutdatedAdd"
            : "remotePeers.ssh.setup.descAdd",
        )
      : setup.intent === "edit"
        ? t(
            setup.outdated
              ? "remotePeers.ssh.setup.descOutdatedEdit"
              : "remotePeers.ssh.setup.descEdit",
          )
        : t(
            setup.outdated
              ? "remotePeers.ssh.setup.descOutdatedTest"
              : "remotePeers.ssh.setup.descTest",
          );

  const step1Detail = installDone
    ? setup.installedVersion
      ? t("remotePeers.ssh.setup.stepDone", {
          version: `v${setup.installedVersion.replace(/^v/iu, "")}`,
        })
      : t("remotePeers.ssh.setup.stepDoneNoVersion")
    : "npm install -g @codexhost/cli";

  return (
    <div className={css.sshSetupView} role="region" aria-live="polite">
      <div className={css.sshSetupTarget}>
        <span className={css.colorDot} data-color={color} aria-hidden="true" />
        <span className={css.sshSetupTargetName} title={displayName}>
          {displayName}
        </span>
        {targetEndpoint && targetEndpoint !== displayName && (
          <span className={css.sshEndpointPill} title={targetEndpoint}>
            {targetEndpoint}
          </span>
        )}
      </div>

      <div className={css.sshSetupHero} data-tone={heroTone}>
        <span
          className={css.sshSetupHeroBadge}
          data-tone={setup.phase === "error" ? "error" : heroTone}
        >
          <SetupHeroIcon phase={setup.phase} />
        </span>
        <div className={css.sshSetupHeroText}>
          <h4 className={css.sshSetupHeroTitle}>{heroTitle}</h4>
          <p className={css.sshSetupHeroDesc}>{heroDesc}</p>
        </div>
      </div>

      <ol className={css.sshSetupSteps}>
        <li className={css.sshSetupStep} data-state={step1State}>
          <SetupStepBadge stepNumber={1} state={step1State} />
          <div className={css.sshSetupStepBody}>
            <span className={css.sshSetupStepTitle}>
              {t(
                setup.outdated
                  ? "remotePeers.ssh.setup.stepUpdate"
                  : "remotePeers.ssh.setup.stepInstall",
              )}
            </span>
            <span className={installDone ? css.sshSetupStepMeta : css.sshSetupStepCode}>
              {step1Detail}
            </span>
          </div>
        </li>
        <li className={css.sshSetupStep} data-state={step2State}>
          <SetupStepBadge stepNumber={2} state={step2State} />
          <div className={css.sshSetupStepBody}>
            <span className={css.sshSetupStepTitle}>
              {t(
                setup.intent === "add"
                  ? "remotePeers.ssh.setup.stepConnectAdd"
                  : setup.intent === "edit"
                    ? "remotePeers.ssh.setup.stepConnectEdit"
                    : "remotePeers.ssh.setup.stepConnectTest",
              )}
            </span>
          </div>
        </li>
      </ol>

      {setup.phase === "error" && setup.errorMessage && (
        <div className={css.sshSetupError} role="alert">
          {setup.failedStep === "install"
            ? t("remotePeers.ssh.installFailed", { message: setup.errorMessage })
            : setup.errorMessage}
        </div>
      )}
    </div>
  );
}

export function RemotePeerSshForm({
  configHosts,
  selectedConfigAlias,
  onSelectConfigHost,
  host,
  onHostChange,
  onHostBlur,
  user,
  onUserChange,
  port,
  onPortChange,
  identityFile,
  onIdentityFileChange,
  password,
  onPasswordChange,
  installAuthorizedKey,
  onInstallAuthorizedKeyChange,
  disabled,
  testResult,
  testResultRef,
  autoFocusHost = true,
  managedKeyActive = false,
  onClearManagedKey,
  passwordPlaceholder,
  t,
}: {
  configHosts: readonly RemotePeerSshConfigHost[];
  selectedConfigAlias: string;
  onSelectConfigHost: (alias: string) => void;
  host: string;
  onHostChange: (value: string) => void;
  onHostBlur: () => void;
  user: string;
  onUserChange: (value: string) => void;
  port: string;
  onPortChange: (value: string) => void;
  identityFile: string;
  onIdentityFileChange: (value: string) => void;
  password: string;
  onPasswordChange: (value: string) => void;
  installAuthorizedKey: boolean;
  onInstallAuthorizedKeyChange: (checked: boolean) => void;
  disabled: boolean;
  testResult: RemotePeerSshTestResult | null;
  testResultRef?: Ref<HTMLDivElement>;
  autoFocusHost?: boolean;
  managedKeyActive?: boolean;
  onClearManagedKey?: () => void;
  passwordPlaceholder?: string;
  t: RemotePeersTranslate;
}): ReactNode {
  const configSelectId = useId();
  const hostId = useId();
  const userId = useId();
  const portId = useId();
  const passwordId = useId();
  const identityFileId = useId();

  const hasPassword = password.length > 0;
  const hasIdentityFile = identityFile.trim().length > 0;
  const showManagedKeyBadge = managedKeyActive && !hasIdentityFile && !hasPassword;

  const sshTestSummary =
    testResult !== null && testResult.ok && testResult.codexhostInstalled
      ? [
          t("remotePeers.testSuccess"),
          testResult.latencyMs !== undefined
            ? t("remotePeers.latencyMs", { ms: testResult.latencyMs })
            : undefined,
          testResult.version ? `v${testResult.version.replace(/^v/iu, "")}` : undefined,
          testResult.hostname,
        ]
          .filter(Boolean)
          .join(" · ")
      : testResult !== null && (!testResult.ok || !testResult.codexhostInstalled)
        ? [t("remotePeers.testFailed"), testResult.error].filter(Boolean).join(" · ")
        : null;

  return (
    <>
      {configHosts.length > 0 && (
        <div className={css.field}>
          <label htmlFor={configSelectId} className={css.label}>
            {t("remotePeers.ssh.configHost")}
          </label>
          <SelectField
            id={configSelectId}
            className={css.raisedSelect}
            value={selectedConfigAlias}
            disabled={disabled}
            options={[
              { value: "", label: t("remotePeers.ssh.configHostPlaceholder") },
              ...configHosts.map((entry) => {
                const targetSummary = [
                  entry.user ? `${entry.user}@${entry.hostName ?? entry.alias}` : entry.hostName,
                  entry.port !== undefined && entry.port !== 22 ? `:${String(entry.port)}` : "",
                ]
                  .filter(Boolean)
                  .join("");
                return {
                  value: entry.alias,
                  label: entry.alias,
                  ...(targetSummary && targetSummary !== entry.alias
                    ? { description: targetSummary }
                    : {}),
                };
              }),
            ]}
            onChange={onSelectConfigHost}
          />
        </div>
      )}

      <div className={css.field}>
        <label htmlFor={hostId} className={css.label}>
          {t("remotePeers.ssh.host")}
        </label>
        <input
          id={hostId}
          className={settingsControlStyles.input}
          value={host}
          disabled={disabled}
          placeholder={t("remotePeers.ssh.hostPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          {...(autoFocusHost ? { "data-modal-autofocus": true } : {})}
          onChange={(event) => onHostChange(event.target.value)}
          onBlur={onHostBlur}
        />
      </div>

      <div className={css.sshInlineGrid}>
        <div className={css.field}>
          <label htmlFor={userId} className={css.label}>
            {t("remotePeers.ssh.user")}
          </label>
          <input
            id={userId}
            className={settingsControlStyles.input}
            value={user}
            disabled={disabled}
            placeholder={t("remotePeers.ssh.userPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onUserChange(event.target.value)}
          />
        </div>
        <div className={css.field}>
          <label htmlFor={portId} className={css.label}>
            {t("remotePeers.ssh.port")}
          </label>
          <input
            id={portId}
            className={settingsControlStyles.input}
            type="text"
            inputMode="numeric"
            value={port}
            disabled={disabled}
            placeholder="22"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onPortChange(event.target.value)}
          />
        </div>
      </div>

      <div className={css.field}>
        <div className={css.fieldHead}>
          <label htmlFor={identityFileId} className={css.label}>
            {t("remotePeers.ssh.identityFile")}
          </label>
          {showManagedKeyBadge && (
            <span className={css.fieldHeadActions}>
              <span className={css.managedKeyBadge}>
                <CheckMarkIcon className={css.testCheckIcon} />
                <span>{t("remotePeers.ssh.managedKeyActive")}</span>
              </span>
              {onClearManagedKey && (
                <button
                  type="button"
                  className={css.modeToggle}
                  disabled={disabled}
                  onClick={onClearManagedKey}
                >
                  {t("remotePeers.ssh.clearManagedKey")}
                </button>
              )}
            </span>
          )}
        </div>
        <input
          id={identityFileId}
          className={settingsControlStyles.input}
          value={identityFile}
          disabled={disabled}
          placeholder={
            showManagedKeyBadge
              ? t("remotePeers.ssh.identityFileManagedPlaceholder")
              : t("remotePeers.ssh.identityFilePlaceholder")
          }
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onIdentityFileChange(event.target.value)}
        />
      </div>

      <div className={css.field}>
        <label htmlFor={passwordId} className={css.label}>
          {t("remotePeers.ssh.passwordOptional")}
        </label>
        <input
          id={passwordId}
          type="password"
          className={settingsControlStyles.input}
          value={password}
          disabled={disabled}
          placeholder={passwordPlaceholder ?? t("remotePeers.ssh.passwordOptionalPlaceholder")}
          autoComplete="new-password"
          onChange={(event) => onPasswordChange(event.target.value)}
        />
        {hasPassword && (
          <Checkbox
            size="sm"
            checked={installAuthorizedKey}
            disabled={disabled}
            className={css.sshCheckboxRow}
            onChange={onInstallAuthorizedKeyChange}
            label={
              <span className={css.sshCheckboxLabel}>
                {t("remotePeers.ssh.installAuthorizedKey")}
              </span>
            }
          />
        )}
      </div>

      {testResult !== null && sshTestSummary !== null && (
        <div
          ref={testResultRef}
          className={css.testInline}
          data-ok={testResult.ok && testResult.codexhostInstalled}
          role={testResult.ok && testResult.codexhostInstalled ? "status" : "alert"}
        >
          {testResult.ok && testResult.codexhostInstalled ? (
            <CheckMarkIcon className={css.testCheckIcon} />
          ) : (
            <span className={css.testDot} aria-hidden="true" />
          )}
          <span className={css.testInlineText} title={sshTestSummary}>
            {sshTestSummary}
          </span>
        </div>
      )}
    </>
  );
}
