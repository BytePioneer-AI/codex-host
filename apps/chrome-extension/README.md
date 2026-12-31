# CodexHost Chrome Extension

Connect your real Chrome (or Edge / Brave / Arc / Dia / Vivaldi) tabs directly to CodexHost Agents while reusing the full `codexhost browser` Playwright control stack (`snapshot`, `run`, `dialog`, `console`, `network`, `screenshot`, `run-code`, and `handoff`), plus a native Chrome Side Panel that embeds your local CodexHost chat workspace.

## Load in Chrome

1. Start CodexHost Web or Desktop Shell (which automatically installs and registers the native messaging host `dev.codexhost.browser`), or click the one-click Chrome Extension setup action in CodexHost Settings / Sidebar Browser.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select this `apps/chrome-extension` directory.
4. Click the **CodexHost** icon in the Chrome toolbar to open the native Side Panel chat.
5. Click **Share tab** in the Side Panel header on any `http://` or `https://` page to share it with CodexHost Agents (or ask an Agent to open a page in your local Chrome via `codexhost browser open <url> --target chrome`).

## Toolbar icon and updates

The toolbar button follows the app icon selected in the local CodexHost desktop app. If Chrome starts first, the button shows the last synced icon until CodexHost reconnects. The extension listing keeps the original icon.

If the extension is already installed, update CodexHost and click **Reload** once on the existing extension in `chrome://extensions`. If you loaded a separate copy, update that folder first. Your extension stays installed and pinned. Subsequent icon changes take effect without a reload.
