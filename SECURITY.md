# Security Policy

## Threat Model & Safety Defaults

1. **No credentials stored in config or code:** Facebook login, 2FA, and Messenger E2EE PIN entry happen interactively inside the container's headed Chromium browser via noVNC. Session cookies live only inside the persistent `/data/chrome-profile` volume.
2. **noVNC has no native authentication:** Port `6080` MUST only be reachable behind an authenticating proxy (e.g., Cloudflare Access restricted to a single owner identity or local SSH tunnel). Never publish `6080` directly to the public internet.
3. **Human-in-the-loop write gates:** Outbound messages (`FB_ALLOW_SEND`), listing publication (`FB_ALLOW_PUBLISH`), and listing status changes (`FB_ALLOW_STATUS_CHANGE`) default to `0` (disabled). Even when enabled, sending a reply requires an explicit two-step draft approval (`create_draft` -> `send_draft`) to prevent prompt-injection attacks from untrusted buyer messages. Publishing uses a listing draft that can be previewed first, is published at most once, only inside the send window and under a daily cap; the server does not force the preview.
5. **Uploaded photos:** Only JPEG, PNG and WebP (checked by magic bytes, not by name) within `FB_MAX_PHOTO_BYTES` are stored, under server-chosen names inside `${FB_DATA_DIR}/photos/<item_id>/`. They are not re-encoded, so metadata such as GPS position is uploaded to Facebook as received; strip it first if it matters.
4. **MCP transport authentication:** HTTP mode refuses to start without a `MCP_AUTH_TOKEN` of at least 16 characters, checked with constant-time comparison.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than a public issue.
