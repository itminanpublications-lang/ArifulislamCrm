# One-shot provisioning image for a fresh Chatwoot install.
#
# Built and pushed by .github/workflows/build-setup.yml to
#   ghcr.io/itminanpublications-lang/arifulislamcrm-setup:latest
#
# Run it once against the same database and Redis as Chatwoot. It needs the
# same environment as the app (SECRET_KEY_BASE, POSTGRES_* or DATABASE_URL,
# REDIS_URL), because Rails will not boot in production without them.
#
# Mount or map a persistent /app/storage if you can: the script writes a
# versioned flag there (.setup_done_v2) so it does not repeat itself, and
# .setup_credentials with the credentials it creates. An older flag
# (.setup_done) is ignored on purpose: a server set up by an older version of
# the script runs the new steps once. Without persistence it simply runs again,
# which is harmless - every step is idempotent, and a credential that already
# exists is not printed again.
FROM chatwoot/chatwoot:v4.20.2-ce

COPY auto_setup.rb /app/setup/auto_setup.rb

ENV RAILS_ENV=production
ENV NODE_ENV=production

# The base image's entrypoint starts the Rails server and would ignore the CMD
# below. Clearing it makes this container run the script and exit.
ENTRYPOINT []

CMD ["bundle", "exec", "rails", "runner", "/app/setup/auto_setup.rb"]
