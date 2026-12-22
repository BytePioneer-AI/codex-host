/** Encode an opaque Thread link component for Markdown and bare prose links. */
export function encodeThreadLinkComponent(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\.+$/u, (dots) => "%2E".repeat(dots.length));
}
