import { constantTimeEqual, signAppleClientSecret, verifyRs256JwtWithJwks } from "./crypto.mjs";

function requireProviderSub(value, label) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  throw new Error(`${label} missing`);
}

export function getOAuthProviderConfig(provider, env) {
  if (provider === "github") {
    const clientId = (env.GITHUB_CLIENT_ID || "").trim();
    const clientSecret = (env.GITHUB_CLIENT_SECRET || "").trim();
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret };
  }
  if (provider === "google") {
    const clientId = (env.GOOGLE_CLIENT_ID || "").trim();
    const clientSecret = (env.GOOGLE_CLIENT_SECRET || "").trim();
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret };
  }
  if (provider === "apple") {
    const clientId = (env.APPLE_CLIENT_ID || "").trim();
    const teamId = (env.APPLE_TEAM_ID || "").trim();
    const keyId = (env.APPLE_KEY_ID || "").trim();
    const privateKeyPem = (env.APPLE_PRIVATE_KEY || "").trim();
    const staticSecret = (env.APPLE_CLIENT_SECRET || "").trim();
    if (!clientId || (!staticSecret && (!teamId || !keyId || !privateKeyPem))) return null;
    return { clientId, teamId, keyId, privateKeyPem, staticSecret };
  }
  return null;
}

export async function exchangeGitHubCode({ code, redirectUri, config, fetchImpl }) {
  const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "codexhost-account",
    },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenRes.ok) throw new Error("GitHub token exchange failed");
  const tokenJson = await tokenRes.json();
  if (!tokenJson?.access_token) throw new Error("GitHub access_token missing");

  const ghHeaders = {
    authorization: `Bearer ${tokenJson.access_token}`,
    accept: "application/vnd.github+json",
    "user-agent": "codexhost-account",
  };
  const userRes = await fetchImpl("https://api.github.com/user", { headers: ghHeaders });
  if (!userRes.ok) throw new Error("GitHub user fetch failed");
  const ghUser = await userRes.json();

  let email = typeof ghUser.email === "string" ? ghUser.email : null;
  if (!email) {
    const emailRes = await fetchImpl("https://api.github.com/user/emails", { headers: ghHeaders });
    if (emailRes.ok) {
      const emails = await emailRes.json();
      if (Array.isArray(emails)) {
        const primary =
          emails.find((e) => e?.primary && e?.verified) || emails.find((e) => e?.verified);
        email = primary?.email ?? null;
      }
    }
  }

  return {
    providerSub: requireProviderSub(ghUser?.id, "GitHub user id"),
    displayName: ghUser.name || ghUser.login || "GitHub User",
    avatarUrl: ghUser.avatar_url || null,
    email,
  };
}

export async function exchangeGoogleCode({ code, codeVerifier, redirectUri, config, fetchImpl }) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const tokenRes = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!tokenRes.ok) throw new Error("Google token exchange failed");
  const tokenJson = await tokenRes.json();
  if (!tokenJson?.access_token) throw new Error("Google access_token missing");

  const infoRes = await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${tokenJson.access_token}` },
  });
  if (!infoRes.ok) throw new Error("Google userinfo fetch failed");
  const profile = await infoRes.json();

  return {
    providerSub: requireProviderSub(profile?.sub, "Google sub"),
    displayName: profile.name || profile.email || "Google User",
    avatarUrl: profile.picture || null,
    email: profile.email || null,
  };
}

export async function exchangeAppleCode({
  code,
  redirectUri,
  config,
  rawUserJson,
  expectedNonce,
  fetchImpl,
  nowMs,
}) {
  const clientSecret =
    config.staticSecret ||
    (await signAppleClientSecret({
      teamId: config.teamId,
      clientId: config.clientId,
      keyId: config.keyId,
      privateKeyPem: config.privateKeyPem,
      nowMs,
    }));

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: config.clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
  });
  const tokenRes = await fetchImpl("https://appleid.apple.com/auth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!tokenRes.ok) throw new Error("Apple token exchange failed");
  const tokenJson = await tokenRes.json();
  if (!tokenJson?.id_token) throw new Error("Apple id_token missing");

  const jwksRes = await fetchImpl("https://appleid.apple.com/auth/keys");
  if (!jwksRes.ok) throw new Error("Apple JWKS fetch failed");
  const jwks = await jwksRes.json();

  const claims = await verifyRs256JwtWithJwks(tokenJson.id_token, jwks, {
    issuer: "https://appleid.apple.com",
    audience: config.clientId,
    nowMs,
  });

  if (
    typeof expectedNonce !== "string" ||
    expectedNonce.length === 0 ||
    typeof claims?.nonce !== "string" ||
    !constantTimeEqual(claims.nonce, expectedNonce)
  ) {
    throw new Error("Apple id_token nonce mismatch");
  }

  let displayName = null;
  if (rawUserJson) {
    try {
      const parsedUser = JSON.parse(rawUserJson);
      const first = parsedUser?.name?.firstName || "";
      const last = parsedUser?.name?.lastName || "";
      const joined = `${first} ${last}`.trim();
      if (joined) displayName = joined;
    } catch {
      // Ignore optional Apple user payload parse failures.
    }
  }

  return {
    providerSub: requireProviderSub(claims?.sub, "Apple sub"),
    displayName: displayName || claims.email || "Apple User",
    avatarUrl: null,
    email: claims.email || null,
  };
}
