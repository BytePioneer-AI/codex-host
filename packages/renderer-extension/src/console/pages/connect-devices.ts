import { encode } from "uqr";
import {
  webAccessStateSchema,
  webServeResultSchema,
  type WebAccessState,
} from "@codexhost/shared-contracts";
import type { RendererSettingsPageDefinition } from "../../settings/core.js";
import { consolePost } from "../api.js";
import { confirmAction } from "../confirm.js";
import { button, h } from "../dom.js";

/** A local view of Web's connection state. All mutations use Web's existing RPCs. */
export function createConnectDevicesPage(locale: string): RendererSettingsPageDefinition {
  const chinese = locale.startsWith("zh");
  const t = (zh: string, en: string, es: string): string =>
    chinese ? zh : locale === "es" ? es : en;
  const kindLabels = {
    public: t("公开地址", "Public address", "Dirección pública"),
    relay: t("中转", "Relay", "Relay"),
    "tailscale-funnel": t(
      "Tailscale Funnel · 公开",
      "Tailscale Funnel · Public",
      "Tailscale Funnel · Público",
    ),
    "tailscale-https": "",
    tailscale: "Tailscale",
    lan: t("局域网", "Local network", "Red local"),
    virtual: t("虚拟网络", "Virtual network", "Red virtual"),
  };
  const kindHints = {
    public: t(
      "通过 --public-url 配置的地址，登录仍需要访问令牌。",
      "The address configured with --public-url; access still requires a token.",
      "La dirección configurada con --public-url; el acceso sigue requiriendo un token.",
    ),
    relay: t(
      "经中转访问，TLS 在这台电脑上解开，中转看不到内容。登录仍需要访问令牌。",
      "Through the relay. TLS ends on this computer, so the relay cannot read the content. An access token is still required.",
      "A través del Relay. TLS termina en este equipo, por lo que el Relay no puede leer el contenido. Se sigue requiriendo un token de acceso.",
    ),
    "tailscale-funnel": t(
      "互联网中的任何人都能访问登录页，登录仍需要访问令牌。",
      "Anyone on the Internet can reach the sign-in page. An access token is still required.",
      "Cualquier persona en Internet puede acceder a la página de inicio de sesión. Se sigue requiriendo un token de acceso.",
    ),
    "tailscale-https": t(
      "全程加密，支持推送通知。手机需开着 Tailscale。",
      "Encrypted, with push notification support. Your phone needs Tailscale on.",
      "Cifrado, con soporte para notificaciones push. Tu teléfono necesita tener Tailscale activado.",
    ),
    tailscale: t(
      "手机也登录 Tailscale 后，在任意网络都能连接。",
      "Works from any network once your phone is on Tailscale.",
      "Funciona desde cualquier red una vez que tu teléfono esté conectado a Tailscale.",
    ),
    lan: t(
      "需连接同一 Wi-Fi。HTTP 未加密，请只在你信任的网络中使用。",
      "Same Wi-Fi only. HTTP is not encrypted, so use a network you trust.",
      "Solo en la misma red Wi-Fi. HTTP no está cifrado, así que usa una red de confianza.",
    ),
    virtual: t(
      "通常只有这台电脑上的虚拟机能访问。",
      "Usually reachable only from virtual machines on this computer.",
      "Normalmente solo accesible desde máquinas virtuales en este equipo.",
    ),
  };
  return {
    id: "connect-devices",
    label: t("连接设备", "Connect devices", "Conectar dispositivos"),
    icon: "mobile",
    mount({ content, signal }) {
      const document = content.ownerDocument;
      const body = h(document, "section", { className: "console-panel console-connect" });
      const status = h(document, "p", { role: "status" });
      const error = h(document, "p", { role: "alert" });
      const title = h(
        document,
        "h1",
        { className: "settings-section-label" },
        t("连接设备", "Connect devices", "Conectar dispositivos"),
      );
      content.append(title, status, error, body);
      let state: WebAccessState | undefined;
      let selected: string | undefined;
      let busy = false;
      let restarting = false;
      const request = (method: string, params = {}): Promise<unknown> =>
        consolePost("/api/web/request", { method: `codexhost/${method}`, params }, signal);
      const failure = (cause: unknown): void => {
        if (!signal.aborted)
          error.textContent = cause instanceof Error ? cause.message : String(cause);
      };
      const load = async (): Promise<void> => {
        const data = webAccessStateSchema.parse(await request("accessTokenGet"));
        if (signal.aborted) return;
        state = data;
        render();
      };
      const mutate = async (method: string, params = {}): Promise<void> => {
        busy = true;
        error.textContent = "";
        render();
        try {
          const result = await request(method, params);
          if (method === "tailscaleServeSet") {
            const reply = webServeResultSchema.parse(result);
            if (reply.error) error.textContent = reply.error;
            else if (reply.state.status === "serving") selected = reply.state.url;
          }
          const lanReply =
            method === "lanSet" ? (result as { changed: boolean; restarting?: boolean }) : null;
          if (lanReply !== null && lanReply.changed && lanReply.restarting !== false) {
            restarting = true;
            status.textContent = t(
              "正在重启 Web… 等待恢复连接。",
              "Restarting Web… waiting for reconnection.",
              "Reiniciando Web… esperando reconexión.",
            );
            // Retry reads only. Never repeat a configuration write after a disconnect.
            const target = (params as { enabled: boolean }).enabled;
            const deadline = Date.now() + 60_000;
            while (!signal.aborted) {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
              try {
                await load();
                if (state?.background?.lan === target) break;
              } catch {
                /* Expected during the supervised restart. */
              }
              if (Date.now() >= deadline)
                throw new Error(
                  t(
                    "无法确认 Web 已恢复，请刷新检查。",
                    "Cannot confirm Web recovery. Refresh to check.",
                    "No se puede confirmar la recuperación de Web. Actualiza para comprobar.",
                  ),
                );
            }
          } else await load();
        } finally {
          busy = restarting = false;
          status.textContent = "";
          if (!signal.aborted) render();
        }
      };
      const confirm = (
        title: string,
        description: string,
        method: string,
        params = {},
        extraContent?: Node,
      ): void => {
        confirmAction(
          content,
          signal,
          title,
          description,
          () => mutate(method, params),
          locale,
          extraContent,
        );
      };
      function render(): void {
        if (!state || signal.aborted) return;
        const data = state;
        const field = (
          label: string,
          value: string,
          copyLabel = t("复制", "Copy", "Copiar"),
        ): HTMLElement => {
          const input = h(document, "input", {
            className: "console-input",
            "aria-label": label,
            readonly: true,
            value,
          });
          input.addEventListener("focus", () => input.select());
          const copy = button(document, copyLabel, () => {
            void navigator.clipboard.writeText(value).then(
              () => {
                copy.textContent = t("已复制", "Copied", "Copiado");
              },
              () => {
                copy.textContent = t("复制失败", "Copy failed", "Error al copiar");
              },
            );
          });
          return h(
            document,
            "div",
            { className: "console-connect-field" },
            h(document, "p", {}, label),
            h(document, "div", { className: "console-actions" }, input, copy),
          );
        };
        const toggle = (
          label: string,
          enabled: boolean,
          disabled: boolean,
          onChange: () => void,
        ): HTMLElement => {
          const control = h(document, "input", {
            type: "checkbox",
            role: "switch",
            "aria-label": label,
          });
          control.checked = enabled;
          control.disabled = busy || disabled;
          control.addEventListener("change", () => {
            control.checked = enabled;
            onChange();
          });
          return h(
            document,
            "label",
            { className: "console-connect-setting" },
            h(document, "span", {}, label),
            control,
          );
        };
        const route =
          data.networkUrls.find((entry) => entry.url === selected) ?? data.networkUrls[0];
        selected = route?.url;
        const link = route ? `${route.url}#token=${data.secret}` : undefined;
        const routes = h(
          document,
          "fieldset",
          { className: "console-connect-routes" },
          h(document, "legend", {}, t("连接方式", "Connect through", "Conectar a través de")),
        );
        const addRoutes = (container: HTMLElement, kinds: string[]): void => {
          for (const address of kinds.flatMap((kind) =>
            data.networkUrls.filter((entry) => kind === entry.kind),
          )) {
            const radio = h(document, "input", { type: "radio", name: "connection-address" });
            radio.checked = address.url === selected;
            radio.addEventListener("change", () => {
              selected = address.url;
              render();
            });
            container.append(
              h(
                document,
                "label",
                { className: "console-connect-route", "data-connect-route": address.kind },
                radio,
                h(
                  document,
                  "span",
                  { className: "console-connect-route-text" },
                  h(
                    document,
                    "span",
                    { className: "console-connect-route-title" },
                    kindLabels[address.kind],
                    h(
                      document,
                      "span",
                      { className: "console-connect-address" },
                      new URL(address.url).host,
                    ),
                  ),
                  address.url === selected
                    ? h(
                        document,
                        "span",
                        { className: "console-connect-hint" },
                        kindHints[address.kind],
                      )
                    : null,
                ),
              ),
            );
          }
        };
        addRoutes(routes, ["public", "relay"]);
        const direct = h(document, "div", {
          className: "console-connect-group",
          "data-connect-group": "direct",
        });
        if (data.background) {
          const enabled = data.background.lan;
          direct.append(
            toggle(
              t(
                "直连（局域网、Tailscale IP）",
                "Direct (LAN, Tailscale IP)",
                "Directa (LAN, IP de Tailscale)",
              ),
              enabled,
              false,
              () => {
                confirm(
                  t(
                    enabled ? "关闭直连" : "开启直连",
                    enabled ? "Disable direct access" : "Enable direct access",
                    enabled ? "Desactivar acceso directo" : "Activar acceso directo",
                  ),
                  enabled
                    ? t(
                        "将停止监听局域网并断开通过局域网连接的远程设备；正常情况下在进程内切换并保留本机当前会话（仅回退路径会重启 Web），Host 上的任务不受影响。",
                        "Stops listening on the local network and disconnects remote LAN devices. Switches in place while keeping local sessions on this computer (Web only restarts on fallback); Host tasks continue.",
                        "Se dejarán de aceptar conexiones por LAN y se desconectarán los dispositivos remotos de esa red. Se conservarán las sesiones locales. Web solo se reiniciará si es necesario. Las tareas del Host continuarán.",
                      )
                    : t(
                        "将通过未加密的 HTTP 监听所有 IPv4 网卡；正常情况下在进程内切换并保留既有连接（仅回退路径会重启 Web），Host 上的任务不受影响。",
                        "Listens on every IPv4 interface over unencrypted HTTP. Switches in place and keeps existing connections (Web only restarts on fallback); Host tasks continue.",
                        "Escucha en todas las interfaces IPv4 mediante HTTP sin cifrar. Cambia en el momento y mantiene las conexiones existentes (Web solo se reinicia si recurre a respaldo); las tareas del Host continúan.",
                      ),
                  "lanSet",
                  { enabled: !enabled },
                );
              },
            ),
          );
        }
        if (
          direct.childElementCount === 0 &&
          data.networkUrls.some((entry) => ["tailscale", "lan", "virtual"].includes(entry.kind))
        ) {
          direct.append(
            h(
              document,
              "span",
              { className: "console-connect-setting" },
              t(
                "直连（局域网、Tailscale IP）",
                "Direct (LAN, Tailscale IP)",
                "Directa (LAN, IP de Tailscale)",
              ),
            ),
          );
        }
        addRoutes(direct, ["tailscale", "lan"]);
        const virtual = data.networkUrls.filter((entry) => entry.kind === "virtual");
        if (virtual.length > 0) {
          const other = h(
            document,
            "details",
            {
              className: "console-connect-other",
              open:
                body.querySelector("details")?.open ??
                !data.networkUrls.some((entry) => ["tailscale", "lan"].includes(entry.kind)),
            },
            h(
              document,
              "summary",
              {},
              t(
                `其他地址（${virtual.length}）`,
                `Other addresses (${virtual.length})`,
                `Otras direcciones (${virtual.length})`,
              ),
            ),
          );
          addRoutes(other, ["virtual"]);
          direct.append(other);
        }
        if (direct.childElementCount > 0) routes.append(direct);
        const serving = data.tailscale.status === "serving";
        const serve = h(document, "div", {
          className: "console-connect-group",
          "data-connect-group": "tailscale",
        });
        routes.append(serve);
        serve.append(
          toggle(
            "Tailscale HTTPS",
            serving,
            !["serving", "not-serving"].includes(data.tailscale.status),
            () => {
              confirm(
                t(
                  serving ? "关闭 Tailscale Serve" : "开启 Tailscale Serve",
                  serving ? "Disable Tailscale Serve" : "Enable Tailscale Serve",
                  serving ? "Desactivar Tailscale Serve" : "Activar Tailscale Serve",
                ),
                serving
                  ? t(
                      "仅移除指向当前 Web 的根路径转发？其他路径和端口将保留。",
                      "Remove only the root forwarding to this Web server? Other paths and ports will be kept.",
                      "¿Quitar solo el reenvío de la raíz a este servidor Web? Se conservarán las demás rutas y puertos.",
                    )
                  : t(
                      "将 HTTPS 根路径转发到当前 Web？Web 退出后配置仍保留，占用同一端口的其他程序也会被转发。",
                      "Forward the HTTPS root to this Web server? This stays configured after Web exits, and another program using this port would also be forwarded.",
                      "¿Reenviar la raíz HTTPS a este servidor Web? Esto seguirá configurado después de cerrar Web, y cualquier otro programa que use este puerto también se reenviará.",
                    ),
                "tailscaleServeSet",
                { enabled: !serving },
                data.tailscale.status === "not-serving"
                  ? field(
                      t("Serve 命令", "Serve command", "Comando de Serve"),
                      data.tailscale.command,
                      t("复制命令", "Copy command", "Copiar comando"),
                    )
                  : undefined,
              );
            },
          ),
        );
        if (data.tailscale.status !== "not-serving" && data.tailscale.status !== "serving") {
          const hints = {
            "not-installed": t(
              "未检测到 Tailscale。请安装其 CLI 后使用 Serve。",
              "Install the Tailscale CLI to use Serve.",
              "Instala la CLI de Tailscale para usar Serve.",
            ),
            "not-running": t(
              "Tailscale 未运行，请先在这台电脑上启动 Tailscale。",
              "Start Tailscale on this computer first.",
              "Inicia Tailscale en este equipo primero.",
            ),
            "not-logged-in": t(
              "请先在这台电脑上登录 Tailscale。",
              "Sign in to Tailscale on this computer first.",
              "Inicia sesión en Tailscale en este equipo primero.",
            ),
            "https-disabled": t(
              "请先在 Tailscale 管理后台开启 HTTPS 证书。",
              "Enable HTTPS certificates in Tailscale first.",
              "Activa los certificados HTTPS en Tailscale primero.",
            ),
            occupied: t(
              "HTTPS 443 根路径已转发到别处：",
              "HTTPS 443 root already forwards elsewhere: ",
              "La raíz HTTPS 443 ya se reenvía a otro destino: ",
            ),
            error: t(
              "无法读取 Tailscale 状态：",
              "Could not read Tailscale state: ",
              "No se pudo leer el estado de Tailscale: ",
            ),
          };
          serve.append(
            h(
              document,
              "p",
              {},
              hints[data.tailscale.status] +
                (data.tailscale.status === "occupied"
                  ? data.tailscale.target
                  : data.tailscale.status === "error"
                    ? data.tailscale.message
                    : ""),
            ),
          );
        }
        addRoutes(serve, ["tailscale-https", "tailscale-funnel"]);
        const qr = h(document, "div", { className: "console-connect-qr" });
        if (link) {
          const code = encode(link, { ecc: "M", border: 2 });
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", `0 0 ${code.size} ${code.size}`);
          svg.setAttribute("role", "img");
          svg.setAttribute(
            "aria-label",
            t("登录二维码", "Sign-in QR code", "Código QR de inicio de sesión"),
          );
          const plate = document.createElementNS(svg.namespaceURI, "rect");
          plate.setAttribute("width", "100%");
          plate.setAttribute("height", "100%");
          plate.setAttribute("fill", "#fff");
          const modules = document.createElementNS(svg.namespaceURI, "path");
          modules.setAttribute("fill", "#000");
          modules.setAttribute(
            "d",
            code.data
              .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
              .join(""),
          );
          svg.append(plate, modules);
          const enlarge = button(document, svg, () => {
            qr.classList.toggle("is-enlarged");
          });
          enlarge.setAttribute(
            "aria-label",
            t("放大或缩小二维码", "Resize QR code", "Cambiar tamaño del código QR"),
          );
          qr.append(enlarge);
        }
        body.replaceChildren(
          h(document, "div", { className: "console-connect-main" }, qr, routes),
          field(
            link
              ? t("登录链接", "Sign-in link", "Enlace de inicio de sesión")
              : t("访问令牌", "Access token", "Token de acceso"),
            link ?? data.secret,
          ),
          h(
            document,
            "p",
            {},
            t(
              "二维码和链接都包含访问令牌，拿到的人可以操作这台电脑，请勿外传。",
              "The QR code and link contain an access token that grants control of this computer. Keep them private.",
              "El código QR y el enlace contienen un token de acceso que otorga control sobre este equipo. Mantenlos en privado.",
            ),
          ),
        );
        if (route?.kind === "public" && route.url.startsWith("http:"))
          body.append(
            h(
              document,
              "p",
              {},
              t(
                "此 HTTP 地址以明文传输内容，请只在你信任的网络中使用。",
                "This HTTP address is unencrypted. Use only trusted networks.",
                "Esta dirección HTTP no está cifrada. Usa solo redes de confianza.",
              ),
            ),
          );
        if (data.background) {
          const background = data.background;
          body.append(
            toggle(
              t("登录后自动启动", "Start at login", "Ejecutar al iniciar sesión"),
              background.autostart.status === "on",
              restarting,
              () => {
                void mutate("autostartSet", {
                  enabled: background.autostart.status !== "on",
                }).catch(failure);
              },
            ),
          );
          if (background.autostart.status === "invalid")
            body.append(h(document, "p", { role: "alert" }, background.autostart.reason));
        }
        const regenerate = button(
          document,
          t("重新生成令牌…", "Regenerate token…", "Regenerar token…"),
          () => {
            confirm(
              t("重新生成访问令牌？", "Regenerate access token?", "¿Regenerar el token de acceso?"),
              t(
                "其他设备会立即退出登录，需要重新扫码。运行中的任务不受影响。",
                "Every other device is signed out immediately and has to scan the new QR code. Running tasks are not affected.",
                "Se cerrará la sesión en todos los demás dispositivos de inmediato y tendrán que escanear el nuevo código QR. Las tareas en ejecución no se ven afectadas.",
              ),
              "accessTokenRegenerate",
            );
          },
        );
        regenerate.disabled = busy;
        body.append(
          h(
            document,
            "p",
            {},
            data.lastUsedAt === null
              ? t(
                  "还没有设备登录",
                  "No device has signed in yet",
                  "Ningún dispositivo ha iniciado sesión todavía",
                )
              : `${t("最近使用：", "Last used: ", "Último uso: ")}${new Date(data.lastUsedAt).toLocaleString(locale)}`,
          ),
          regenerate,
        );
      }
      status.textContent = t("正在加载…", "Loading…", "Cargando…");
      void load()
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          failure(cause);
          const open = button(
            document,
            t("启动并打开 Web", "Start and open Web", "Iniciar y abrir Web"),
            () => {
              open.disabled = true;
              void consolePost("/api/web/open", {}, signal)
                .then(() => {
                  error.textContent = "";
                  return load();
                })
                .catch(failure)
                .finally(() => {
                  open.disabled = false;
                });
            },
          );
          body.append(open);
        })
        .finally(() => {
          status.textContent = "";
        });
    },
  };
}
