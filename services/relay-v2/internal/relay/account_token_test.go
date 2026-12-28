package relay

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

type testAccountKeypair struct {
	kid  string
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
}

func newTestAccountKeypair(t *testing.T, kid string) testAccountKeypair {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return testAccountKeypair{kid: kid, pub: pub, priv: priv}
}

func (k testAccountKeypair) pubBase64URL() string {
	return base64.RawURLEncoding.EncodeToString(k.pub)
}

func (k testAccountKeypair) spec() string {
	return k.kid + ":" + k.pubBase64URL()
}

func signTestRelayToken(t *testing.T, priv ed25519.PrivateKey, header map[string]any, payload map[string]any) string {
	t.Helper()
	hb, err := json.Marshal(header)
	if err != nil {
		t.Fatalf("marshal header: %v", err)
	}
	pb, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	hEnc := base64.RawURLEncoding.EncodeToString(hb)
	pEnc := base64.RawURLEncoding.EncodeToString(pb)
	input := hEnc + "." + pEnc
	sig := ed25519.Sign(priv, []byte(input))
	return input + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestAccountTokenVerifierVerifyAndClaims(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	k2 := newTestAccountKeypair(t, "k2")

	v, err := NewAccountTokenVerifier(k1.spec()+","+k2.spec(), "", func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewAccountTokenVerifier: %v", err)
	}
	if !v.HasKeys() {
		t.Fatalf("expected HasKeys() == true")
	}

	tok := signTestRelayToken(t, k2.priv,
		map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": "k2"},
		map[string]any{
			"iss":             DefaultAccountIssuer,
			"aud":             DefaultAccountAudience,
			"sub":             "usr_123",
			"tier":            "pro",
			"exp":             now.Add(10 * time.Minute).Unix(),
			"dailyQuotaBytes": 5_000_000_000,
			"rateBytesPerSec": 2_500_000,
		},
	)
	claims, ok := v.Verify(tok)
	if !ok {
		t.Fatalf("expected valid token to verify")
	}
	if claims.UserID != "usr_123" || claims.Tier != "pro" || claims.DailyQuotaBytes != 5_000_000_000 || claims.RateBytesPerSec != 2_500_000 {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	// Array aud is also supported.
	tokArrAud := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss": DefaultAccountIssuer,
			"aud": []string{"other-service", DefaultAccountAudience},
			"sub": "usr_arr",
			"exp": now.Add(time.Minute).Unix(),
		},
	)
	claimsArr, ok := v.Verify(tokArrAud)
	if !ok || claimsArr.UserID != "usr_arr" {
		t.Fatalf("expected array aud token to verify, ok=%v claims=%+v", ok, claimsArr)
	}

	// Clock skew: expired 30s ago passes (within 60s skew); expired 61s ago fails.
	tokSkewOK := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss": DefaultAccountIssuer,
			"aud": DefaultAccountAudience,
			"sub": "usr_skew",
			"exp": now.Add(-30 * time.Second).Unix(),
		},
	)
	if _, ok := v.Verify(tokSkewOK); !ok {
		t.Fatalf("expected token expired 30s ago to pass within 60s clock skew")
	}

	tokExpired := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss": DefaultAccountIssuer,
			"aud": DefaultAccountAudience,
			"sub": "usr_expired",
			"exp": now.Add(-61 * time.Second).Unix(),
		},
	)
	if _, err := v.verifyDetailed(tokExpired); !errors.Is(err, errTokenExpired) {
		t.Fatalf("expected errTokenExpired, got %v", err)
	}
}

func TestAccountTokenVerifierSingleBarePubkeyAndHotRotation(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	k2 := newTestAccountKeypair(t, "k2")

	// Single public key without kid: prefix should still verify tokens carrying a kid.
	v, err := NewAccountTokenVerifier(k1.pubBase64URL(), "https://custom-auth.example", func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewAccountTokenVerifier: %v", err)
	}
	tokK1 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": "k1"},
		map[string]any{
			"iss": "https://custom-auth.example",
			"aud": DefaultAccountAudience,
			"sub": "usr_single",
			"exp": now.Add(time.Minute).Unix(),
		},
	)
	if claims, ok := v.Verify(tokK1); !ok || claims.UserID != "usr_single" {
		t.Fatalf("expected bare pubkey to verify token with kid, ok=%v claims=%+v", ok, claims)
	}

	// Hot-rotate to k1 + k2, then rotate solely to k2.
	if err := v.SetPubkeys(k1.spec() + "," + k2.spec()); err != nil {
		t.Fatalf("SetPubkeys k1+k2: %v", err)
	}
	tokK2 := signTestRelayToken(t, k2.priv,
		map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": "k2"},
		map[string]any{
			"iss": "https://custom-auth.example",
			"aud": DefaultAccountAudience,
			"sub": "usr_rot",
			"exp": now.Add(time.Minute).Unix(),
		},
	)
	if _, ok := v.Verify(tokK1); !ok {
		t.Fatalf("expected k1 to verify during overlap")
	}
	if _, ok := v.Verify(tokK2); !ok {
		t.Fatalf("expected k2 to verify during overlap")
	}

	if err := v.SetPubkeys(k2.spec()); err != nil {
		t.Fatalf("SetPubkeys k2: %v", err)
	}
	if _, ok := v.Verify(tokK1); ok {
		t.Fatalf("expected retired k1 token to stop verifying after rotation")
	}
	if _, ok := v.Verify(tokK2); !ok {
		t.Fatalf("expected k2 token to remain valid after rotation")
	}
}

func TestAccountTokenVerifierRejectionsAndFallback(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	rogue := newTestAccountKeypair(t, "k1")

	// Empty pubkeys never panics and returns unverified.
	unconfigured, err := NewAccountTokenVerifier("", "", func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewAccountTokenVerifier empty: %v", err)
	}
	if unconfigured.HasKeys() {
		t.Fatalf("expected HasKeys() == false")
	}
	if _, ok := unconfigured.Verify("anything.here.sig"); ok {
		t.Fatalf("expected unconfigured verifier to return false")
	}

	// Malformed pubkey specs are rejected.
	for _, badSpec := range []string{":abc", "k1:", "k1:not-valid-base64!", "k1:" + base64.RawURLEncoding.EncodeToString([]byte("short"))} {
		if _, _, err := ParseAccountPubkeys(badSpec); err == nil {
			t.Fatalf("expected ParseAccountPubkeys(%q) to fail", badSpec)
		}
	}

	v, err := NewAccountTokenVerifier(k1.spec(), "", func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewAccountTokenVerifier: %v", err)
	}

	cases := []struct {
		name  string
		token string
	}{
		{"empty", ""},
		{"two parts", "abc.def"},
		{"four parts", "a.b.c.d"},
		{"wrong alg", signTestRelayToken(t, k1.priv, map[string]any{"alg": "HS256", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1", "exp": now.Add(time.Minute).Unix()})},
		{"wrong iss", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": "https://evil.example", "aud": DefaultAccountAudience, "sub": "u1", "exp": now.Add(time.Minute).Unix()})},
		{"wrong aud", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": "other", "sub": "u1", "exp": now.Add(time.Minute).Unix()})},
		{"empty sub", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "   ", "exp": now.Add(time.Minute).Unix()})},
		{"missing exp", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1"})},
		{"nbf in future", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1", "nbf": now.Add(5 * time.Minute).Unix(), "exp": now.Add(10 * time.Minute).Unix()})},
		{"unknown kid", signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k99"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1", "exp": now.Add(time.Minute).Unix()})},
		{"rogue signature", signTestRelayToken(t, rogue.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1", "exp": now.Add(time.Minute).Unix()})},
		{"tampered payload", func() string {
			good := signTestRelayToken(t, k1.priv, map[string]any{"alg": "EdDSA", "kid": "k1"}, map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "u1", "exp": now.Add(time.Minute).Unix()})
			parts := strings.Split(good, ".")
			tampered := base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"https://account.chost.dev","aud":"codexhost-relay-v2","sub":"u2","exp":1899999999}`))
			return parts[0] + "." + tampered + "." + parts[2]
		}()},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, ok := v.Verify(tc.token); ok {
				t.Fatalf("expected Verify(%s) == false", tc.name)
			}
		})
	}
}
