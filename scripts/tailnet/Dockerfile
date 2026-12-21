FROM headscale/headscale@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0 AS control
COPY config.yaml /etc/headscale/config.yaml

FROM tailscale/tailscale@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4 AS ts
FROM node:24-bookworm-slim
COPY --from=ts /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
RUN apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends iproute2 iptables git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /runtime
COPY runtime/ .
COPY check.mjs client.js fake-codex.js ./
RUN printf '%s\n' '#!/bin/sh' 'if [ "$1" = "--version" ]; then echo "codex-cli 0.156.0"; else exec node /runtime/fake-codex.js --credit; fi' >/usr/local/bin/codex && chmod +x /usr/local/bin/codex
CMD ["tailscaled", "--state=/tmp/tailscaled.state", "--no-logs-no-support"]
