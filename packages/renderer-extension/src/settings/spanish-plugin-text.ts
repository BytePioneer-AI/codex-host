// Plugin manifests and catalog responses share a strict v1 schema. Translate
// only recognized source text so updated or third-party instructions stay intact.
const translations = new Map<string, string>([
  [
    "Requires Node.js 18 or later (including npm).",
    "Requiere Node.js 18 o superior (incluye npm).",
  ],
  [
    "Requires Node.js 22 or later (including npm). The CLI installs the cmd, cmdc and command-code launchers; on Windows Command Code uses cmdc because cmd is the built-in shell.",
    "Requiere Node.js 22 o superior (incluye npm). La CLI instala los comandos de inicio cmd, cmdc y command-code; en Windows, como cmd es el intérprete de comandos del sistema, Command Code usa cmdc.",
  ],
  [
    "After installation, run command-code login (or cmdc login on Windows) in a terminal to sign in, then reconnect. Models, permission modes and taste profiles are read from Command Code's native configuration.",
    "Después de instalar, ejecuta command-code login en la terminal (cmdc login en Windows) para iniciar sesión y luego vuelve a conectar. Los modelos, los modos de permisos y la configuración de Taste provienen de la configuración nativa de Command Code.",
  ],
  [
    "Run copilot; use /login only if authentication is unavailable. Existing native authentication on the target Host can be reused. CODEXHOST_COPILOT_COMMAND selects an existing CLI installation. Windows npm launchers resolve to that installation's actual JavaScript or executable entrypoint; arbitrary shell wrappers are not supported.",
    "Ejecuta copilot; si falta autenticación, usa /login. Puede reutilizar la sesión nativa existente del Host de destino; CODEXHOST_COPILOT_COMMAND puede indicar una instalación de CLI existente. El iniciador de npm en Windows se resuelve al archivo JavaScript o ejecutable real de la misma instalación y no admite scripts envolventes de shell arbitrarios.",
  ],
  [
    "Minimum version: 0.1.7-rc.1\nLatest verified: 0.3.0-rc.5\nSession format: V4",
    "Versión mínima: 0.1.7-rc.1\nÚltima verificada: 0.3.0-rc.5\nFormato de sesión: V4",
  ],
  [
    "Install the official DeepSeek Harness desktop app (no Node.js required), or install the standalone CLI with npm (requires Node.js). For a non-default install location, set the app or CLI path in connection settings.",
    "Puedes instalar la app de escritorio oficial de DeepSeek Harness (no requiere Node.js) o instalar la CLI independiente mediante npm (requiere instalar Node.js primero). Para ubicaciones no predeterminadas, indica la ruta de la app o de la CLI en la configuración de conexión.",
  ],
  [
    "Check again, then open Web UI to configure your provider (DSH Desktop and Web profiles maintain separate provider configurations). Stop any manually started dsh web first.",
    "Después de volver a detectar, abre la interfaz web para configurar el proveedor (la configuración del proveedor de la app de escritorio de DSH y la del perfil web son independientes). Si ya iniciaste dsh web manualmente, detenlo primero.",
  ],
  [
    "Requires Node.js 18 or later (including npm). Supported platforms: macOS ARM64, Windows x64 and Linux x64.",
    "Requiere Node.js 18 o superior (incluye npm). Compatible con macOS ARM64, Windows x64 y Linux x64.",
  ],
  [
    "After installation, run doubao login in a terminal to sign in, then reconnect.",
    "Después de instalar, ejecuta doubao login en la terminal para iniciar sesión y luego vuelve a conectar.",
  ],
  [
    "Requires Node.js 20 or later (including npm).",
    "Requiere Node.js 20 o superior (incluye npm).",
  ],
  [
    "On macOS/Linux, install Git first. Linux also needs curl and xz-utils.",
    "En macOS / Linux, instala Git primero; en Linux también se requieren curl y xz-utils.",
  ],
  [
    "After installation, run hermes or sign in with Google AI Ultra in Accounts & Quotas for a separate monthly Gemini 4 allowance.",
    "Después de instalar, puedes ejecutar hermes o iniciar sesión con un clic en Google AI Ultra desde «Cuentas y cuotas» para usar la cuota mensual independiente de Gemini 4.",
  ],
  ["On Windows, install Git for Windows first.", "En Windows, instala Git for Windows primero."],
  [
    "Install MiniMax Code CLI (0.7.1 or later) using the official instructions.",
    "Instala MiniMax Code CLI (versión 0.7.1 o superior) según las instrucciones oficiales.",
  ],
  [
    "Configure your Provider in MiniMax Code. Run mcode login when your Provider requires it, then check the connection again.",
    "Configura el servicio de modelos en MiniMax Code. Si el servicio requiere iniciar sesión, ejecuta mcode login y vuelve a comprobar la conexión.",
  ],
  ["Requires Node.js (including npm).", "Requiere instalar primero Node.js (incluye npm)."],
  [
    "Download and install the WorkBuddy desktop app.",
    "Descarga e instala la aplicación de escritorio WorkBuddy.",
  ],
  [
    "The bundled CLI may require separate login. Restart codexhost after changing the installation path.",
    "La CLI integrada puede requerir iniciar sesión por separado. Reinicia codexhost después de cambiar la ruta de instalación.",
  ],
  [
    "Download and install the WorkBuddy China desktop app. codexhost uses its bundled CLI, not WorkBuddy AI or the standalone CodeBuddy CLI.",
    "Descarga e instala la aplicación de escritorio WorkBuddy (edición China). codexhost usa la CLI integrada en la aplicación; no puede sustituirse por WorkBuddy AI ni por CodeBuddy CLI.",
  ],
  [
    "Install ZCode Desktop and sign in with a Start Plan account. If ZCode is not in the default location (/Applications/ZCode.app on macOS, %LOCALAPPDATA%\\Programs\\ZCode on Windows, /opt/ZCode on Linux), set its path in the connection settings.",
    "Instala ZCode Desktop e inicia sesión en tu cuenta de Start Plan. Si ZCode no está en la ubicación de instalación predeterminada (/Applications/ZCode.app en macOS, %LOCALAPPDATA%\\Programs\\ZCode en Windows o /opt/ZCode en Linux), puedes indicar su ruta en la configuración de conexión.",
  ],
  [
    "Check again after signing in. The ZCode Desktop window does not need to stay open.",
    "Vuelve a detectar después de iniciar sesión; no es necesario mantener abierta la ventana de ZCode al usarlo.",
  ],
]);

export function spanishPluginText(source: string): string {
  const command = /^After installation, run ([a-z][a-z -]*) to complete login or setup\.$/u.exec(
    source,
  )?.[1];
  return command
    ? `Después de instalar, ejecuta ${command} para iniciar sesión o completar la configuración.`
    : (translations.get(source) ?? source);
}
