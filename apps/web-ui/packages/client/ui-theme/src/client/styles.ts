import type { Context } from "@deepseek-ai/cordis";
import "../styles/base.css";
import "../styles/corner-shape.css";
import "../styles/design-platform.css";
import "../styles/focus.css";
import "../styles/onboarding.css";
import "../styles/scrollbar.css";
import "../styles/gradient-shadow-text.css";
import "../styles/shiki.css";
import "../styles/tailwind.css";

/**
 * Global theme stylesheets are statically imported above so Vite bundles,
 * minifies, and deduplicates them into static CSS assets rather than embedding
 * raw CSS strings inside the JavaScript entry chunk.
 * @param _ctx - Owning plugin context.
 */
export function installThemeStyles(_ctx: Context): void {
  // Static CSS imports attach all light/dark theme variables and base rules at load time.
}
