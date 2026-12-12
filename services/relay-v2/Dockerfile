FROM golang:1.24-alpine AS builder

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY cmd ./cmd
COPY internal ./internal
COPY webshell_embed.go ./
COPY web-shell/embedded/index.html ./web-shell/embedded/index.html
COPY web-shell/sw.js ./web-shell/sw.js
COPY web-shell/assets ./web-shell/assets

ARG TARGETOS=linux
ARG TARGETARCH=amd64
ARG VERSION=0.1.0

RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath \
    -ldflags="-s -w -X github.com/BytePioneer-AI/codex-host/services/relay-v2/internal/relay.Version=${VERSION}" \
    -o /out/codexhost-relay-v2 ./cmd/codexhost-relay-v2 && \
    mkdir -p /data

FROM scratch

COPY --from=builder /out/codexhost-relay-v2 /codexhost-relay-v2
COPY --from=builder --chown=65532:65532 /data /data

USER 65532:65532

EXPOSE 8080
VOLUME ["/data"]

ENTRYPOINT ["/codexhost-relay-v2"]
CMD ["--listen", ":8080", "--data-dir", "/data"]
