export function parseHttpProxyUrl(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const raw = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim();
  if (!raw || !/^http:\/\//iu.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" && parsed.hostname ? parsed : undefined;
  } catch {
    return undefined;
  }
}
