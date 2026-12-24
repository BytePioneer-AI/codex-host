import { consolePost } from "../api.js";
import { confirmAction } from "../confirm.js";
import { button, h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import type { ConsoleOverview, ConsoleState } from "../state.js";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "../../settings/icons.js";
import type {
  RendererSettingsPageDefinition,
  RendererSettingsPageMountContext,
} from "../../settings/core.js";
import { mountReportActions } from "./report-actions.js";
import { renderStartupDiagnostics } from "./diagnostics.js";

type Tone = "ok" | "warn" | "bad" | "info";

function summaryView(
  overview: ConsoleOverview,
  messages: ConsoleMessages,
): { tone: Tone; icon: RendererSettingsIconName; title: string; detail: string } {
  const { state, detail } = overview.summary;
  if (state === "starting") {
    return {
      tone: "info",
      icon: "refresh",
      title: messages.startingTitle,
      detail: messages.startingDetail,
    };
  }
  if (state === "running") {
    return { tone: "ok", icon: "check", title: messages.running, detail: messages.runningDetail };
  }
  if (state === "integration-unavailable") {
    return {
      tone: "warn",
      icon: "alert",
      title: messages.integration,
      detail: [messages.integrationDetail, detail].filter(Boolean).join("\n"),
    };
  }
  if (state === "startup-failed") {
    return { tone: "bad", icon: "alert", title: messages.failed, detail: detail ?? "" };
  }
  if (state === "desktop-missing") {
    return { tone: "bad", icon: "unavailable", title: messages.missing, detail: detail ?? "" };
  }
  return { tone: "info", icon: "play", title: messages.stopped, detail: messages.stoppedDetail };
}

export function createOverviewPage(
  messages: ConsoleMessages,
  state: ConsoleState,
  navigate: (pageId: string) => void,
  locale: string,
): RendererSettingsPageDefinition {
  return Object.freeze({
    id: "overview",
    label: messages.overview,
    icon: "dashboard" as const,
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      let launching = false;
      const render = (): void => {
        if (context.content.querySelector("dialog")) return;
        const overview = state.overview;
        if (!overview) return;
        const summary = summaryView(overview, messages);
        const actions = h(document, "div", { className: "console-actions" });
        const summaryState = overview.summary.state;
        if (
          summaryState !== "starting" &&
          summaryState !== "running" &&
          summaryState !== "integration-unavailable"
        ) {
          const start = button(
            document,
            [
              createRendererSettingsIcon("play", 14),
              launching ? messages.starting : messages.start,
            ],
            () => {
              launching = true;
              render();
              void consolePost("/api/launch")
                .catch(() => undefined)
                .finally(() => {
                  window.setTimeout(() => {
                    launching = false;
                    void state.refresh();
                  }, 4_000);
                });
            },
            summaryState === "stopped" ? "primary" : "secondary",
          );
          start.disabled = launching || !overview.launchAvailable;
          actions.append(start);
        }
        const chinese = locale.startsWith("zh");
        const actionError = h(document, "p", { role: "alert" });
        const openWeb = (target: HTMLButtonElement, connectDevices: boolean): void => {
          target.disabled = true;
          actionError.textContent = "";
          void consolePost("/api/web/open", { connectDevices })
            .catch((cause: unknown) => {
              actionError.textContent = cause instanceof Error ? cause.message : String(cause);
            })
            .finally(() => {
              target.disabled = false;
            });
        };
        const web = button(
          document,
          chinese ? "打开 Web" : locale === "es" ? "Abrir Web" : "Open Web",
          () => openWeb(web, false),
          "primary",
        );
        const remote = button(
          document,
          [
            createRendererSettingsIcon("mobile", 14),
            chinese
              ? "远程访问（手机 / 其他电脑）"
              : locale === "es"
                ? "Acceso remoto (teléfono / otros equipos)"
                : "Remote access (phone / other computers)",
          ],
          () => openWeb(remote, true),
        );
        web.className += " console-web__open";
        remote.className += " console-web__remote";
        actions.append(
          button(document, chinese ? "停止" : locale === "es" ? "Detener" : "Stop", () => {
            confirmAction(
              context.content,
              context.signal,
              chinese
                ? "停止 codexhost？"
                : locale === "es"
                  ? "¿Detener codexhost?"
                  : "Stop codexhost?",
              chinese
                ? "将关闭所有 codexhost 服务，包括此控制台。运行中的任务和 Web 终端会被中断，会话数据保留。"
                : locale === "es"
                  ? "Detiene todos los servicios de codexhost, incluida esta consola. Se interrumpirán las tareas en ejecución y las terminales Web; los datos de sesión se conservan."
                  : "Stop all codexhost services, including this console. Running tasks and Web terminals will be interrupted; session data is kept.",
              async () => {
                await consolePost("/api/stop");
                state.markStopped();
              },
              locale,
            );
          }),
        );
        if (state.update?.updateAvailable) {
          actions.append(
            button(document, `${messages.viewUpdate} · ${state.update.latestVersion ?? ""}`, () =>
              navigate("updates"),
            ),
          );
        }

        const distribution = overview.console.distribution;
        const installation = distribution
          ? distribution.distribution === "npm"
            ? messages.npm
            : messages.installer
          : messages.source;
        const desktop = overview.inspect?.desktop;
        const version = distribution?.version ?? overview.console.version;

        const desktopVersionText = !desktop
          ? messages.missing
          : desktop.version === "unknown" || desktop.version === "0.0.0.0"
            ? messages.versionUnknown
            : desktop.version;

        const resolveDesktopSource = () => {
          if (!desktop) return null;
          const platform = desktop.platform;
          const identity = desktop.identity;
          if (platform === "windows" || identity?.packageFamilyName) {
            if (identity?.appxActivation) return messages.desktopSourceMsix;
            // An explicit null marks a portable root. An older Launcher omits the
            // field entirely, which leaves the source unknown rather than portable.
            if (identity?.appxActivation === null) return messages.desktopSourcePortable;
            return null;
          }
          if (platform === "macos" || identity?.bundleIdentifier) {
            return messages.desktopSourceAppBundle;
          }
          if (platform === "linux" || identity?.brand) {
            return messages.desktopSourceLinuxPackage;
          }
          return null;
        };

        const desktopSourceText = resolveDesktopSource();

        const versionFacts: [string, string][] = [
          [messages.hostVersion, version === "source" ? messages.development : version],
          [messages.desktopVersion, desktopVersionText],
        ];
        if (desktopSourceText) {
          versionFacts.push([messages.desktopSource, desktopSourceText]);
        }
        if (desktop?.installRoot) {
          versionFacts.push([messages.desktopPath, desktop.installRoot]);
        }
        versionFacts.push([messages.installationType, installation]);
        const versions = h(
          document,
          "dl",
          { className: "console-versions" },
          ...versionFacts.map(([label, value]) =>
            h(
              document,
              "div",
              { className: "console-version-card" },
              h(document, "dt", {}, label),
              h(document, "dd", {}, value),
            ),
          ),
        );

        context.content.replaceChildren(
          h(document, "h1", { className: "settings-section-label" }, messages.overview),
          h(
            document,
            "section",
            { className: "console-hero", "data-tone": summary.tone },
            h(
              document,
              "div",
              { className: "console-hero__icon" },
              createRendererSettingsIcon(summary.icon, 20),
            ),
            h(
              document,
              "div",
              { className: "console-hero__copy" },
              h(document, "div", { className: "console-hero__title" }, summary.title),
              summary.detail
                ? h(document, "div", { className: "console-hero__detail" }, summary.detail)
                : null,
            ),
            actions,
          ),
          h(
            document,
            "section",
            { className: "console-web" },
            h(
              document,
              "div",
              { className: "console-web__copy" },
              h(document, "div", { className: "console-hero__title" }, "Web"),
              h(
                document,
                "div",
                { className: "console-hero__detail" },
                chinese
                  ? "在浏览器里使用同样的界面，也可以用手机或其他电脑远程访问本机的所有 Agent。"
                  : locale === "es"
                    ? "Usa la misma interfaz en un navegador o accede a cada agente local desde un teléfono u otro equipo."
                    : "Use the same interface in a browser, or reach every local Agent from a phone or another computer.",
              ),
            ),
            h(document, "div", { className: "console-web__buttons" }, web, remote),
          ),
          actionError,
          versions,
          ...renderStartupDiagnostics(document, messages, overview, locale),
          h(document, "h2", { className: "console-section-title" }, messages.quickActions),
          mountReportActions(document, messages, overview),
        );
      };
      render();
      return state.subscribe(render);
    },
  });
}
