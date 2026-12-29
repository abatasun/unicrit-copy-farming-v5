FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    NORDVPN_COUNTRY=Singapore

# NordVPN (official repo) + Node.js 22
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      wget curl ca-certificates apt-transport-https gnupg iproute2 iptables && \
    wget -qO /etc/apt/trusted.gpg.d/nordvpn_public.asc https://repo.nordvpn.com/gpg/nordvpn_public.asc && \
    echo "deb https://repo.nordvpn.com/deb/nordvpn/debian stable main" > /etc/apt/sources.list.d/nordvpn.list && \
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get update && \
    apt-get install -y --no-install-recommends nordvpn nodejs && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Zapout / screener / meme sell — credentials mounted at runtime (~/.config/gmgn)
RUN npm install -g gmgn-cli@1.6.6

WORKDIR /app

COPY package.json package-lock.json ./
# Install all deps (incl. typescript / @types) for compile, then prune
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npx tsc && \
    npm prune --omit=dev && \
    rm -rf src tsconfig.json

ENV NODE_ENV=production

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

VOLUME ["/app/data"]

ENTRYPOINT ["/entrypoint.sh"]
