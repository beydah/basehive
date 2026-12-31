# syntax=docker/dockerfile:1
# BaseHive is one static binary. Go is only needed while building; the panel is embedded.
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine3.25 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd cmd
COPY internal internal
ARG VERSION=dev TARGETOS TARGETARCH
# Two threads at most, so that building on a live server does not fill its CPU
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOMAXPROCS=2 go build -p 2 -trimpath \
  -ldflags "-s -w -X github.com/beydah/basehive/internal/app.Version=${VERSION}" -o /basehive ./cmd/basehive

FROM cloudflare/cloudflared:2026.12.2 AS tunnel

FROM alpine:3.25.1
LABEL org.opencontainers.image.source=https://github.com/beydah/basehive \
      org.opencontainers.image.description="A light, self-hosted backend on Postgres" \
      org.opencontainers.image.licenses=MIT
RUN apk add --no-cache postgresql17-client ca-certificates tzdata \
 && adduser -D -u 10001 basehive && install -d -o basehive -g basehive -m 700 /data
COPY --from=tunnel /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --from=build /basehive /usr/local/bin/basehive
COPY LICENSE THIRD_PARTY_LICENSES.md /licenses/
COPY LICENSES /licenses/LICENSES
USER basehive
VOLUME /data
EXPOSE 8000
ENV GOMEMLIMIT=400MiB
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 CMD ["basehive", "health"]
ENTRYPOINT ["basehive"]
CMD ["serve"]
