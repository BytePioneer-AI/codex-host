/**
 * Lazy-loaded chunk carrier for the offline React 19 sandbox runtime IIFE source.
 *
 * In Vite builds (`apps/web-ui/apps/web/vite.config.ts`), the `dsh-artifact-react-runtime`
 * plugin replaces this module with the minified React 19 + ReactDOMClient + JSX runtime IIFE
 * string inside its own hashed `/assets/` lazy chunk (zero main-bundle impact, full SRI,
 * pre-compression, PWA Service Worker, subpath proxy, and Relay v2 support).
 *
 * Outside Vite builds (e.g. unit tests), this stays `null` so `web-react-sandbox.ts` falls back
 * to explicit test injection or a validated fetch.
 */
export const ARTIFACT_REACT_RUNTIME_CODE: string | null = null;
