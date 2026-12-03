/** SSH remote peer connection fields, test feedback, and remote codexhost install guide. */
import { useId, useState, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import { CheckMarkIcon } from "./RemoteHostIcon.tsx";
import type { RemotePeersTranslate } from "./RemotePeerPairing.tsx";
import type { RemotePeerSshConfigHost, RemotePeerSshTestResult } from "./ssh-peer-contracts.ts";
import css from "./RemotePeersPanel.module.css";

export interface SshInstallPromptState {
  outdated: boolean;
  installing: boolean;
  installedVersion?: string;
  installedMessage?: string;
  installError?: string;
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
  installPrompt,
  onInstallCodexhost,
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
  installPrompt: SshInstallPromptState | null;
  onInstallCodexhost: () => void;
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
          <select
            id={configSelectId}
            className={css.selfOriginSelect}
            value={selectedConfigAlias}
            disabled={disabled}
            onChange={(event) => onSelectConfigHost(event.target.value)}
          >
            <option value="">{t("remotePeers.ssh.configHostPlaceholder")}</option>
            {configHosts.map((entry) => {
              const targetSummary = [
                entry.user ? `${entry.user}@${entry.hostName ?? entry.alias}` : entry.hostName,
                entry.port !== undefined && entry.port !== 22 ? `:${String(entry.port)}` : "",
              ]
                .filter(Boolean)
                .join("");
              const label =
                targetSummary && targetSummary !== entry.alias
                  ? `${entry.alias} (${targetSummary})`
                  : entry.alias;
              return (
                <option key={entry.alias} value={entry.alias}>
                  {label}
                </option>
              );
            })}
          </select>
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
          <label className={css.sshCheckboxRow}>
            <input
              type="checkbox"
              className={css.projectCheckbox}
              checked={installAuthorizedKey}
              disabled={disabled}
              onChange={(event) => onInstallAuthorizedKeyChange(event.target.checked)}
            />
            <span className={css.sshCheckboxLabel}>
              {t("remotePeers.ssh.installAuthorizedKey")}
            </span>
          </label>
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

        {advancedOpen && (
          <div id={advancedPanelId} className={css.sshAdvancedPanel}>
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
            <p className={css.hint}>{t("remotePeers.ssh.authAutoHint")}</p>
          </div>
        )}
      </div>

      {testResult !== null && sshTestSummary !== null && installPrompt === null && (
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

      {installPrompt !== null && (
        <div className={css.sshInstallCard} role="status">
          {installPrompt.installedMessage !== undefined ? (
            <div className={css.sshInstallSuccessRow}>
              <CheckMarkIcon className={css.testCheckIcon} />
              <span className={css.sshInstallSuccessText}>{installPrompt.installedMessage}</span>
            </div>
          ) : (
            <>
              <div className={css.sshInstallHeader}>
                <span className={css.sshInstallTitle}>
                  {t(
                    installPrompt.outdated
                      ? "remotePeers.ssh.outdatedTitle"
                      : "remotePeers.ssh.installRequiredTitle",
                  )}
                </span>
                <p className={css.hint}>{t("remotePeers.ssh.installRequiredDesc")}</p>
              </div>
              {installPrompt.installError !== undefined && (
                <p className={css.error} role="alert">
                  {t("remotePeers.ssh.installFailed", { message: installPrompt.installError })}
                </p>
              )}
              <div className={css.sshInstallActions}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled || installPrompt.installing}
                  aria-busy={installPrompt.installing}
                  onClick={onInstallCodexhost}
                >
                  {t(
                    installPrompt.installing
                      ? "remotePeers.ssh.installing"
                      : "remotePeers.ssh.installAction",
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
