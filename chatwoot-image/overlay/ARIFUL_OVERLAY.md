# Overlay marker

Files in `chatwoot-image/overlay/` are copied into `/app` of our Chatwoot image
on top of the stock community-edition files. Right now this is the only file
(stage A1: the image pipeline, no changes to Chatwoot yet).

Rules: our own code only, no files from Chatwoot's `enterprise/` directory,
no secrets. Chatwoot's own `/app/LICENSE` is not touched.
