FROM node:22-alpine

# Links the ghcr.io package to the repository.
LABEL org.opencontainers.image.source="https://github.com/itminanpublications-lang/ArifulislamCrm" \
      org.opencontainers.image.description="Ariful Islam CRM bridge: Meta CAPI events, follow-up reminders, lead source capture, sales ledger, side panel"

ENV NODE_ENV=production
WORKDIR /app

# The application files stay owned by root, so the bridge cannot rewrite its own
# code. .dockerignore keeps .env files, datasets.json, tests and local state out.
COPY . .

# /state is the only place the bridge writes (dedup record, reminder state,
# sales database). It is created and handed to the unprivileged user here, so a
# NEW named volume mounted at /state starts out writable by that user.
RUN mkdir -p /state && chown node:node /state
USER node

# No EXPOSE and no published port, on purpose: inside the Docker network the
# bridge is reached as bridge:3000. Caddy forwards only /panel/* to it.

# Answers from inside the container, so nothing has to be published.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

CMD ["node", "--no-warnings=ExperimentalWarning", "server.js"]
