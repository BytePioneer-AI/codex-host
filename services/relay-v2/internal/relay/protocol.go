package relay

// ProtocolVersion is the Relay v2 wire protocol version advertised by /v2/info.
const ProtocolVersion = 2

// DefaultVersion is the default server version string when not overridden via ldflags.
var Version = "0.1.0"

// Custom WebSocket close codes defined by Relay v2.
const (
	CloseBadRequest   = 4400
	CloseUnauthorized = 4401
	CloseForbidden    = 4403
	CloseNotFound     = 4404
	CloseTimeout      = 4408
	CloseReplaced     = 4409
	CloseTooMany      = 4429
)

// Protocol limits and timing defaults.
const (
	MaxFrameBytes            = 256 * 1024 // 256 KiB per binary frame
	MaxControlFrameBytes     = 16 * 1024  // 16 KiB per control JSON message
	DefaultMaxConns          = 2048
	DefaultMaxClientsHost    = 32
	DefaultMaxStandbyPerHost = 2
	MaxMissedPongs           = 2 // disconnect on the 3rd missed pong
	DrainRetryAfterMs        = 1000
	SoftDrainRetryAfterMs    = 60000
	SoftDrainThresholdPct    = 90
	DefaultBillingDay        = 1
	MinBillingDay            = 1
	MaxBillingDay            = 28
	AccessKeyPrefix          = "chrv2_"
	DefaultAPNSTopic         = "ai.bytepioneer.codexhost.ios"
)

// InfoResponse is returned by GET /v2/info.
type InfoResponse struct {
	Protocol                  int      `json:"protocol"`
	Version                   string   `json:"version"`
	Features                  []string `json:"features"`
	AccessKeyRequired         bool     `json:"accessKeyRequired"`
	CDNBaseURL                string   `json:"cdnBaseUrl"`
	Regions                   []string `json:"regions"`
	QuotaDraining             bool     `json:"quotaDraining,omitempty"`
	QuotaExceeded             bool     `json:"quotaExceeded,omitempty"`
	APNSPushSupported         bool     `json:"apnsPushSupported,omitempty"`
	RemoteSelfUpdateSupported bool     `json:"remoteSelfUpdateSupported,omitempty"`
}

// RemoteSelfUpdateResponse is returned by POST /v2/admin/self-update.
type RemoteSelfUpdateResponse struct {
	Status         string `json:"status"`
	CurrentVersion string `json:"currentVersion,omitempty"`
	TargetVersion  string `json:"targetVersion,omitempty"`
}

// HealthzResponse is returned by GET /healthz when JSON is requested via Accept or ?format=json.
type HealthzResponse struct {
	OK          bool    `json:"ok"`
	Accepting   bool    `json:"accepting"`
	Load        float64 `json:"load"`
	ActiveConns int64   `json:"activeConns"`
	Capacity    int64   `json:"capacity"`
	Reason      string  `json:"reason,omitempty"`
}

// ChallengeMessage is sent by the relay on /v2/host immediately after upgrade.
type ChallengeMessage struct {
	Type  string `json:"type"`
	Nonce string `json:"nonce"`
}

// RegisterMessage is sent by a host on /v2/host in response to a challenge.
type RegisterMessage struct {
	Type                string `json:"type"`
	HostID              string `json:"hostId"`
	PublicKey           string `json:"publicKey"`
	Signature           string `json:"signature"`
	AccessKey           string `json:"accessKey,omitempty"`
	AppVersion          string `json:"appVersion,omitempty"`
	Region              string `json:"region,omitempty"`
	RelayToken          string `json:"relayToken,omitempty"`
	DeviceID            string `json:"deviceId,omitempty"`
	Name                string `json:"name,omitempty"`
	Platform            string `json:"platform,omitempty"`
	PrimaryRelayURL     string `json:"primaryRelayUrl,omitempty"`
	ShareFingerprint    string `json:"shareFingerprint,omitempty"`
	Shareable           bool   `json:"shareable,omitempty"`
	SupportsAccountPair bool   `json:"supportsAccountPair,omitempty"`
	SupportsIPLookup    bool   `json:"supportsIpLookup,omitempty"`
}

// RefreshAuthMessage updates or clears a host session's verified account relayToken on /v2/host.
type RefreshAuthMessage struct {
	Type       string `json:"type"`
	RelayToken string `json:"relayToken"`
}

// UpdateProfileMessage updates a host session's non-sensitive account presence profile on /v2/host.
type UpdateProfileMessage struct {
	Type                string `json:"type"`
	DeviceID            string `json:"deviceId,omitempty"`
	Name                string `json:"name,omitempty"`
	Platform            string `json:"platform,omitempty"`
	PrimaryRelayURL     string `json:"primaryRelayUrl,omitempty"`
	ShareFingerprint    string `json:"shareFingerprint,omitempty"`
	Shareable           bool   `json:"shareable,omitempty"`
	SupportsAccountPair bool   `json:"supportsAccountPair,omitempty"`
}

// AccountHostsChangedMessage notifies sibling hosts of the same account that online membership or metadata changed.
type AccountHostsChangedMessage struct {
	Type string `json:"type"`
}

// AccountPairRequestMessage forwards an ephemeral ECDH pairing initiation from a same-account caller to a host.
type AccountPairRequestMessage struct {
	Type          string `json:"type"`
	RequestID     string `json:"requestId"`
	FromDeviceID  string `json:"fromDeviceId"`
	FromName      string `json:"fromName"`
	FromPlatform  string `json:"fromPlatform"`
	FromPublicKey string `json:"fromPublicKey"`
}

// AccountPairResponseMessage is returned by a host on /v2/host with its ephemeral pubkey and encrypted share envelope.
type AccountPairResponseMessage struct {
	Type           string `json:"type"`
	RequestID      string `json:"requestId"`
	OK             bool   `json:"ok"`
	Code           string `json:"code,omitempty"`
	Error          string `json:"error,omitempty"`
	ToDeviceID     string `json:"toDeviceId,omitempty"`
	ToPublicKey    string `json:"toPublicKey,omitempty"`
	BToACiphertext string `json:"bToACiphertext,omitempty"`
}

// AccountPairFinalizeMessage forwards an initiator's encrypted share envelope to complete bidirectional desktop pairing.
type AccountPairFinalizeMessage struct {
	Type           string `json:"type"`
	RequestID      string `json:"requestId"`
	FromDeviceID   string `json:"fromDeviceId"`
	AToBCiphertext string `json:"aToBCiphertext"`
}

// AccountPairFinalizeAckMessage acknowledges completion of bidirectional desktop pairing on /v2/host.
type AccountPairFinalizeAckMessage struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	OK        bool   `json:"ok"`
	Code      string `json:"code,omitempty"`
	Error     string `json:"error,omitempty"`
}

// RegisteredMessage confirms host registration on /v2/host.
type RegisteredMessage struct {
	Type                string `json:"type"`
	HostID              string `json:"hostId"`
	HeartbeatIntervalMs int64  `json:"heartbeatIntervalMs"`
	StandbyPoolSize     int    `json:"standbyPoolSize,omitempty"`
	QuotaDraining       bool   `json:"quotaDraining,omitempty"`
	QuotaExceeded       bool   `json:"quotaExceeded,omitempty"`
}

// StandbyAuthMessage authenticates a pre-warmed standby socket on /v2/standby/{hostId}.
type StandbyAuthMessage struct {
	Type      string `json:"type"`
	HostID    string `json:"hostId"`
	Signature string `json:"signature"`
}

// StandbyReadyMessage confirms that a standby socket has been added to the host's pool.
type StandbyReadyMessage struct {
	Type string `json:"type"`
}

// ReplenishStandbyMessage asks the host control channel to refill its standby pool.
type ReplenishStandbyMessage struct {
	Type      string `json:"type"`
	Available int    `json:"available"`
	Target    int    `json:"target"`
}

// IncomingMessage notifies a host of a pending client waiting to pair.
type IncomingMessage struct {
	Type        string `json:"type"`
	PairToken   string `json:"pairToken"`
	ClientIPRef string `json:"clientIpRef,omitempty"`
}

// PairedMessage starts binary forwarding. Only the standby host receives a lookup reference.
type PairedMessage struct {
	Type        string `json:"type"`
	CDNBaseURL  string `json:"cdnBaseUrl,omitempty"`
	ClientIPRef string `json:"clientIpRef,omitempty"`
}

// ClientIPMessage is exchanged only on the registering host's control connection.
type ClientIPMessage struct {
	Type     string `json:"type"`
	Ref      string `json:"ref"`
	ClientIP string `json:"clientIp,omitempty"`
}

// DrainMessage notifies active control and paired sockets that the relay is shutting down.
type DrainMessage struct {
	Type         string `json:"type"`
	RetryAfterMs int    `json:"retryAfterMs"`
	Reason       string `json:"reason,omitempty"`
}

// QuotaWarningMessage notifies host control channels that the relay entered soft-drain
// (e.g. 90% monthly quota) without causing existing clients to disconnect immediately.
type QuotaWarningMessage struct {
	Type         string `json:"type"`
	RetryAfterMs int    `json:"retryAfterMs"`
	Reason       string `json:"reason,omitempty"`
}
