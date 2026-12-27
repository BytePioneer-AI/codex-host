import { useState, type ReactNode } from "react";
import { InformationCircleIcon } from "@hugeicons/core-free-icons";
import { DisclosureRow, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebRelayProtocol } from "@codexhost/shared-contracts";
import css from "./ConnectDevicesSection.module.css";

export function SelfHostedRelayHelp({
  t,
  protocol = "v1",
}: {
  t: PropsLocale<"codexhostImport">["t"];
  protocol?: WebRelayProtocol;
}): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <div className={css.other} data-self-relay-help>
      <DisclosureRow
        icon={<UiIcon icon={InformationCircleIcon} size={14} />}
        title={t("connectDevices.selfRelay.helpTitle")}
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((prev) => !prev)}
        rowClassName={css.compactDisclosureRow}
        titleClassName={css.compactDisclosureTitle}
      >
        <div className={css.stackSm}>
          {protocol === "v2" ? (
            <ol className={css.relayTutorial}>
              <li>
                {t("connectDevices.selfRelay.v2HelpStart")}
                <code>
                  codexhost-relay-v2 --listen :8443 --public-url https://relay.example.com:8443
                </code>
              </li>
              <li>
                {t("connectDevices.selfRelay.v2HelpLink")}
                <code>codexhost-relay-v2 link</code>
              </li>
              <li>{t("connectDevices.selfRelay.v2HelpConnect")}</li>
            </ol>
          ) : (
            <>
              <ol className={css.relayTutorial}>
                <li>{t("connectDevices.selfRelay.domain")}</li>
                <li>{t("connectDevices.selfRelay.dns")}</li>
                <li>{t("connectDevices.selfRelay.ports")}</li>
                <li>
                  {t("connectDevices.selfRelay.docker")}
                  <code>
                    git clone https://github.com/BytePioneer-AI/codex-host.git /opt/codexhost
                  </code>
                  <code>cd /opt/codexhost/packages/remote-relay/deploy</code>
                  <code>{t("connectDevices.selfRelay.replaceDomain")}</code>
                  <code>echo "RELAY_DOMAIN=example.com" &gt; .env</code>
                  <code>docker compose up -d --build</code>
                </li>
                <li>{t("connectDevices.selfRelay.connect")}</li>
              </ol>
              <p className={css.meta}>{t("connectDevices.selfRelay.noDomain")}</p>
            </>
          )}
          <a
            className={css.link}
            href="https://github.com/BytePioneer-AI/codex-host/blob/main/docs/product/self-hosted-relay.md"
            target="_blank"
            rel="noreferrer"
          >
            {t("connectDevices.selfRelay.docs")}
          </a>
        </div>
      </DisclosureRow>
    </div>
  );
}
