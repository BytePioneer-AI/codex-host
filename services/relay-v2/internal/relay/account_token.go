package relay

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync/atomic"
	"time"
)

const (
	// DefaultAccountIssuer is the expected iss claim for official Relay v2 account tokens.
	DefaultAccountIssuer = "https://account.chost.dev"
	// DefaultAccountAudience is the expected aud claim for Relay v2 account tokens.
	DefaultAccountAudience = "codexhost-relay-v2"

	accountTokenClockSkewSeconds = 60
	maxAccountTokenBytes         = 8 * 1024
)

var (
	errNoAccountPubkeys  = errors.New("no account public keys configured")
	errInvalidToken      = errors.New("invalid relay token")
	errTokenExpired      = errors.New("relay token expired")
	errTokenUntrustedKey = errors.New("unknown or untrusted key id")
	errTokenBadSignature = errors.New("invalid token signature")
)

// AccountClaims holds the verified account identity and optional per-account policy overrides.
type AccountClaims struct {
	UserID          string
	Tier            string
	DailyQuotaBytes int64
	RateBytesPerSec int64
	ExpiresAt       int64
}

func (c AccountClaims) isExpiredAt(nowUnix int64) bool {
	return c.ExpiresAt > 0 && nowUnix > c.ExpiresAt+accountTokenClockSkewSeconds
}

type accountKeyRing struct {
	byKid   map[string]ed25519.PublicKey
	unnamed []ed25519.PublicKey
}

func (r *accountKeyRing) empty() bool {
	return r == nil || (len(r.byKid) == 0 && len(r.unnamed) == 0)
}

// ParseAccountPubkeys parses a comma-separated list of Ed25519 public keys.
// Each item may be "kid:<base64url>" or a bare "<base64url>" key.
func ParseAccountPubkeys(spec string) (byKid map[string]ed25519.PublicKey, unnamed []ed25519.PublicKey, err error) {
	trimmed := strings.TrimSpace(spec)
	if trimmed == "" {
		return nil, nil, nil
	}

	byKid = make(map[string]ed25519.PublicKey)
	for _, rawEntry := range strings.Split(trimmed, ",") {
		entry := strings.TrimSpace(rawEntry)
		if entry == "" {
			continue
		}
		var kid, b64 string
		if k, v, hasColon := strings.Cut(entry, ":"); hasColon {
			kid = strings.TrimSpace(k)
			b64 = strings.TrimSpace(v)
			if kid == "" || b64 == "" {
				return nil, nil, fmt.Errorf("invalid account public key entry %q", entry)
			}
		} else {
			b64 = entry
		}

		pubBytes, decErr := DecodeBase64URL(b64)
		if decErr != nil {
			return nil, nil, fmt.Errorf("decode account public key: %w", decErr)
		}
		if len(pubBytes) != ed25519.PublicKeySize {
			return nil, nil, fmt.Errorf("invalid Ed25519 public key length %d (want %d)", len(pubBytes), ed25519.PublicKeySize)
		}
		pub := ed25519.PublicKey(append([]byte(nil), pubBytes...))
		if kid != "" {
			byKid[kid] = pub
		} else {
			unnamed = append(unnamed, pub)
		}
	}
	return byKid, unnamed, nil
}

// AccountTokenVerifier verifies compact Ed25519 JWT relayTokens offline.
// Key sets can be rotated atomically at runtime via SetPubkeys.
type AccountTokenVerifier struct {
	issuer   string
	audience string
	nowFn    func() time.Time
	ring     atomic.Pointer[accountKeyRing]
}

// NewAccountTokenVerifier creates an offline Ed25519 verifier for relayTokens.
// An empty pubkeysSpec creates an unconfigured verifier that always falls back to unverified.
func NewAccountTokenVerifier(pubkeysSpec, issuer string, nowFn func() time.Time) (*AccountTokenVerifier, error) {
	iss := strings.TrimSpace(issuer)
	if iss == "" {
		iss = DefaultAccountIssuer
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	v := &AccountTokenVerifier{
		issuer:   iss,
		audience: DefaultAccountAudience,
		nowFn:    nowFn,
	}
	if err := v.SetPubkeys(pubkeysSpec); err != nil {
		return nil, err
	}
	return v, nil
}

// SetPubkeys hot-replaces the trusted Ed25519 public keys.
func (v *AccountTokenVerifier) SetPubkeys(spec string) error {
	byKid, unnamed, err := ParseAccountPubkeys(spec)
	if err != nil {
		return err
	}
	v.ring.Store(&accountKeyRing{
		byKid:   byKid,
		unnamed: unnamed,
	})
	return nil
}

// HasKeys reports whether at least one Ed25519 public key is currently configured.
func (v *AccountTokenVerifier) HasKeys() bool {
	if v == nil {
		return false
	}
	return !v.ring.Load().empty()
}

// Verify validates token offline and returns (claims, true) on success.
// Any missing configuration, malformed token, expired claim, or bad signature returns (zero, false)
// so callers never block connections.
func (v *AccountTokenVerifier) Verify(token string) (AccountClaims, bool) {
	claims, err := v.verifyDetailed(token)
	if err != nil {
		return AccountClaims{}, false
	}
	return claims, true
}

type accountJWTHeader struct {
	Alg string `json:"alg"`
	Typ string `json:"typ"`
	Kid string `json:"kid"`
}

type accountJWTPayload struct {
	Iss             string          `json:"iss"`
	Aud             json.RawMessage `json:"aud"`
	Sub             string          `json:"sub"`
	Tier            string          `json:"tier"`
	Exp             *float64        `json:"exp"`
	Nbf             *float64        `json:"nbf"`
	DailyQuotaBytes int64           `json:"dailyQuotaBytes"`
	RateBytesPerSec int64           `json:"rateBytesPerSec"`
}

func (v *AccountTokenVerifier) verifyDetailed(token string) (AccountClaims, error) {
	if v == nil {
		return AccountClaims{}, errNoAccountPubkeys
	}
	ring := v.ring.Load()
	if ring.empty() {
		return AccountClaims{}, errNoAccountPubkeys
	}

	tok := strings.TrimSpace(token)
	if tok == "" || len(tok) > maxAccountTokenBytes {
		return AccountClaims{}, errInvalidToken
	}

	parts := strings.Split(tok, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return AccountClaims{}, errInvalidToken
	}

	headerBytes, err := DecodeBase64URL(parts[0])
	if err != nil {
		return AccountClaims{}, errInvalidToken
	}
	var hdr accountJWTHeader
	if err := json.Unmarshal(headerBytes, &hdr); err != nil {
		return AccountClaims{}, errInvalidToken
	}
	if hdr.Alg != "EdDSA" {
		return AccountClaims{}, errInvalidToken
	}

	payloadBytes, err := DecodeBase64URL(parts[1])
	if err != nil {
		return AccountClaims{}, errInvalidToken
	}
	var pl accountJWTPayload
	if err := json.Unmarshal(payloadBytes, &pl); err != nil {
		return AccountClaims{}, errInvalidToken
	}
	if pl.Iss != v.issuer {
		return AccountClaims{}, errInvalidToken
	}
	if !jwtAudienceMatches(pl.Aud, v.audience) {
		return AccountClaims{}, errInvalidToken
	}
	sub := strings.TrimSpace(pl.Sub)
	if sub == "" {
		return AccountClaims{}, errInvalidToken
	}
	if pl.Exp == nil || math.IsNaN(*pl.Exp) || math.IsInf(*pl.Exp, 0) {
		return AccountClaims{}, errInvalidToken
	}

	nowUnix := v.nowFn().UTC().Unix()
	expUnix := int64(math.Floor(*pl.Exp))
	if nowUnix > expUnix+accountTokenClockSkewSeconds {
		return AccountClaims{}, errTokenExpired
	}
	if pl.Nbf != nil {
		if math.IsNaN(*pl.Nbf) || math.IsInf(*pl.Nbf, 0) {
			return AccountClaims{}, errInvalidToken
		}
		nbfUnix := int64(math.Ceil(*pl.Nbf))
		if nowUnix+accountTokenClockSkewSeconds < nbfUnix {
			return AccountClaims{}, errInvalidToken
		}
	}

	sigBytes, err := DecodeBase64URL(parts[2])
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return AccountClaims{}, errInvalidToken
	}

	candidates := selectAccountPublicKeys(ring, strings.TrimSpace(hdr.Kid))
	if len(candidates) == 0 {
		return AccountClaims{}, errTokenUntrustedKey
	}

	signingInput := []byte(parts[0] + "." + parts[1])
	verified := false
	for _, pub := range candidates {
		if ed25519.Verify(pub, signingInput, sigBytes) {
			verified = true
			break
		}
	}
	if !verified {
		return AccountClaims{}, errTokenBadSignature
	}

	var dailyQuota int64
	if pl.DailyQuotaBytes > 0 {
		dailyQuota = pl.DailyQuotaBytes
	}
	var rateLimit int64
	if pl.RateBytesPerSec > 0 {
		rateLimit = pl.RateBytesPerSec
	}

	return AccountClaims{
		UserID:          sub,
		Tier:            strings.TrimSpace(pl.Tier),
		DailyQuotaBytes: dailyQuota,
		RateBytesPerSec: rateLimit,
		ExpiresAt:       expUnix,
	}, nil
}

func selectAccountPublicKeys(ring *accountKeyRing, kid string) []ed25519.PublicKey {
	if ring == nil {
		return nil
	}
	if kid != "" {
		if pk, ok := ring.byKid[kid]; ok {
			return []ed25519.PublicKey{pk}
		}
		if len(ring.unnamed) > 0 {
			return ring.unnamed
		}
		return nil
	}
	if len(ring.unnamed) > 0 {
		return ring.unnamed
	}
	out := make([]ed25519.PublicKey, 0, len(ring.byKid))
	for _, pk := range ring.byKid {
		out = append(out, pk)
	}
	return out
}

func jwtAudienceMatches(raw json.RawMessage, expected string) bool {
	if len(raw) == 0 {
		return false
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		return single == expected
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		for _, item := range list {
			if item == expected {
				return true
			}
		}
	}
	return false
}
