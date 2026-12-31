/** Records must not persist credentials, such as a token embedded in a Git remote URL. */
export function withoutUrlCredentials(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return withoutUnparsedUrlCredentials(value);
  }
  // `user:token@host:path` parses as an opaque `user:` URL with no host; treat it as unparsed.
  if (!url.host) return withoutUnparsedUrlCredentials(value);
  // An ssh user name (usually `git`) identifies the account, not a secret.
  const keepUser = url.protocol === "ssh:" || url.protocol === "git+ssh:";
  if (!url.password && (keepUser || !url.username)) return value;
  url.password = "";
  if (!keepUser) url.username = "";
  return url.toString();
}

/**
 * Fallback for text the URL parser rejects (a malformed port, or an scp-style remote such as
 * git@host:path). A user name alone is kept for ssh and scp-style remotes; any other user info
 * in front of the authority is dropped so a malformed value cannot smuggle a token into storage.
 */
function withoutUnparsedUrlCredentials(value: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  const authorityStart = scheme ? scheme[0].length : 0;
  const authorityEnd = value.slice(authorityStart).search(scheme ? /[/?#]/ : /\//);
  const authority =
    authorityEnd === -1
      ? value.slice(authorityStart)
      : value.slice(authorityStart, authorityStart + authorityEnd);
  // A URL password may itself contain "@"; an scp-style path may too, after the host.
  const at = scheme ? authority.lastIndexOf("@") : authority.indexOf("@");
  if (at === -1) return value;
  const userInfo = authority.slice(0, at);
  const protocol = scheme?.[1]?.toLowerCase();
  const keepUser = scheme ? protocol === "ssh" || protocol === "git+ssh" : true;
  const kept = keepUser && !userInfo.includes(":") ? `${userInfo}@` : "";
  return value.slice(0, authorityStart) + kept + value.slice(authorityStart + at + 1);
}
