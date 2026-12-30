FROM node:22-alpine
# ssh/sshpass: rooted LG (preview fallback, CX Home editing)
# python + samsungtvws: 2015 Samsung encrypted remote (Spare Room)
RUN apk add --no-cache openssh-client sshpass python3 py3-pip py3-aiohttp py3-cryptography \
 && pip install --no-cache-dir --break-system-packages "samsungtvws[async,encrypted]"
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY helper ./helper
COPY public ./public
ARG APP_VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/DrNoisewater/tv-dashboard"
ENV DATA_DIR=/data PORT=8890 NODE_ENV=production APP_VERSION=${APP_VERSION}
VOLUME /data
EXPOSE 8890
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT}/healthz >/dev/null || exit 1
CMD ["node", "server/index.js"]
