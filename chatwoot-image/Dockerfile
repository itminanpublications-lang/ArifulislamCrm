# Ariful Islam CRM: our own Chatwoot image.
#
# Built and pushed by .github/workflows/build-chatwoot.yml to
#   ghcr.io/itminanpublications-lang/arifulislamcrm-chatwoot:<version>-ce.<n>
#
# The base is the community edition (MIT) of Chatwoot, pinned by digest so a
# re-pushed tag cannot change what we build on. Chatwoot's CE image has no
# enterprise/ directory; this file never adds one.
#
# Stage A1 only: the overlay folder is empty (a marker file). Later stages put
# our own Ruby/ERB/locale/asset files there; they land in /app on top of the
# stock files. /app/LICENSE (Chatwoot's MIT notice) stays untouched.
FROM chatwoot/chatwoot:v4.20.2-ce@sha256:9b3ed8b167d8dff66723567a386526909c3c05e935f25aeaba2490b35629dee3

COPY overlay/ /app/

# Fails the build if the notice is gone or enterprise code ever appears.
RUN test -f /app/LICENSE && test ! -e /app/enterprise
