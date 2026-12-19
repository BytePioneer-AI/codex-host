/** SSH remote peer connection fields, test feedback, and focused remote setup view. */
import { useId, useState, type ReactNode } from "react";
import type { RemotePeerColor } from "@codexhost/shared-contracts";
import { Checkbox, SelectField } from "@deepseek-ai/dsh-client-ui-primitives";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate } from "./RemotePeerPairing.tsx";
import type { RemotePeerSshConfigHost, RemotePeerSshTestResult } from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

export type SshSetupIntent = "add" | "test";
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
    return <span className={css.sshSetupHeroSpinner} aria-hidden="true" />;
  }
  if (phase === "error") {
    return (
      <svg
        width={18}
        height={18}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6.25" />
        <path d="M8 5v3.5M8 11h.01" />
      </svg>
    );
  }
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v7.25M5.25 7.25 8 10l2.75-2.75" />
      <path d="M3 11.25v1a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.25v-1" />
    </svg>
  );
}

type StepVisualState = "pending" | "active" | "done" | "error";

function SetupStepBadge({ stepNumber, state }: { stepNumber: number; state: StepVisualState }) {
  return (
    <span className={css.sshSetupStepBadge} data-state={state} aria-hidden="true">
      {state === "done" ? (
        <CheckMarkIcon className={css.sshSetupStepCheck} />
      ) : state === "active" ? (
        <span className={css.sshSetupStepSpinner} />
      ) : state === "error" ? (
        <svg
          width={11}
          height={11}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
        >
          <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
        </svg>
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

function AdvancedChevron({ expanded }: { expanded: boolean }) {
  return (
    <span className={css.sshAdvancedChevron} data-expanded={expanded} aria-hidden="true">
      <svg
        width={12}
        height={12}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M6 3.75L10.25 8 6 12.25" />
      </svg>
    </span>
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
  t: RemotePeersTranslate;
}): ReactNode {
  const configSelectId = useId();
  const hostId = useId();
  const userId = useId();
  const portId = useId();
  const passwordId = useId();
  const identityFileId = useId();
  const advancedPanelId = useId();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const hasPassword = password.length > 0;
  const hasIdentityFile = identityFile.trim().length > 0;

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
          className={css.input}
          value={host}
          disabled={disabled}
          placeholder={t("remotePeers.ssh.hostPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          data-modal-autofocus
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
            className={css.input}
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
            className={css.input}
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
        <label htmlFor={passwordId} className={css.label}>
          {t("remotePeers.ssh.passwordOptional")}
        </label>
        <input
          id={passwordId}
          type="password"
          className={css.input}
          value={password}
          disabled={disabled}
          placeholder={t("remotePeers.ssh.passwordOptionalPlaceholder")}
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

      <div className={css.sshAdvancedSection}>
        <button
          type="button"
          className={css.sshAdvancedToggle}
          aria-expanded={advancedOpen}
          aria-controls={advancedPanelId}
          disabled={disabled}
          onClick={() => setAdvancedOpen((prev) => !prev)}
        >
          <AdvancedChevron expanded={advancedOpen} />
          <span>{t("remotePeers.ssh.advancedOptions")}</span>
          {!advancedOpen && hasIdentityFile && (
            <span className={css.sshAdvancedSummary} title={identityFile}>
              {identityFile}
            </span>
          )}
        </button>

        <div
          id={advancedPanelId}
          className={css.sshAdvancedCollapse}
          data-open={advancedOpen ? "true" : "false"}
          aria-hidden={!advancedOpen}
          inert={!advancedOpen || undefined}
        >
          <div className={css.sshAdvancedCollapseInner}>
            <div className={css.sshAdvancedPanel}>
              <div className={css.field}>
                <label htmlFor={identityFileId} className={css.label}>
                  {t("remotePeers.ssh.identityFile")}
                </label>
                <input
                  id={identityFileId}
                  className={css.input}
                  value={identityFile}
                  disabled={disabled}
                  placeholder={t("remotePeers.ssh.identityFilePlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => onIdentityFileChange(event.target.value)}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {testResult !== null && sshTestSummary !== null && (
        <div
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
