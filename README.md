# fb-marketplace-mcp

Self-hosted MCP server for personal Facebook Marketplace selling with a persistent headed Chromium profile, interactive noVNC login/checkpoint UI, local SQLite item & draft store, and human-in-the-loop buyer reply approval (unofficial).

## Design Principles

- **Draft & approve by default:** Buyer messages are untrusted input. Outbound actions (`FB_ALLOW_SEND`, `FB_ALLOW_PUBLISH`, `FB_ALLOW_STATUS_CHANGE`) default to `0` and require explicit opt-in in server `.env`. Sending a message always uses a two-step draft workflow (`fb_create_draft` -> human approves -> `fb_send_draft`).
- **No Facebook passwords in env or DB:** Sign in once interactively via the container's noVNC browser UI behind your authenticating reverse proxy (e.g., Cloudflare Access). Cookies persist in `/data/chrome-profile`.
- **Anti-ban guardrails in code:** Daytime send window (`FB_SEND_HOURS`), hourly rate cap (`FB_MAX_SENDS_PER_HOUR`), minimum gap between sends (`FB_MIN_SEND_GAP_SECONDS`), and hard floor price warnings (`min_price`).
- **Stateless Streamable HTTP MCP:** Works behind MCP gateways (`POST /mcp` with Bearer `MCP_AUTH_TOKEN`, `GET /healthz`).

## Development

```bash
npm ci
npm run check
```

See [AGENTS.md](./AGENTS.md) for architecture and contribution rules, and [openapi.yaml](./openapi.yaml) for the HTTP API specification.

## License

MIT
