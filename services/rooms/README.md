# Cloudflare rooms

GitHub Pages deploys this Worker on main with the existing Actions secrets
`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (Edit Cloudflare Workers).
Use a Workers Free account with a workers.dev subdomain. The Pages workflow
verifies a real WebSocket exchange before embedding the public WSS origin in
the site. It keeps the previous site live if deployment or verification fails.
Set the repository variable `DISABLE_CLOUD_ROOMS=true` and run the Pages workflow
again on main to publish WebRTC-only configuration. Existing tabs must reload.

## Room lifetime and privacy

The host and phones initiate outbound connections. A random host secret in the
WebSocket handshake protects ownership across reloads. Each phone uses a private
resume credential and a fresh socket route for each join. Only the projector
receives the credential and guest commands. It checks approval and co-host
permissions before changing state. Anyone with a code can request entry.
Enable approval for private rooms. Keep credentials and WebSocket headers out of logs.

Cloudflare relays room data including names, commands, per-guest queue snapshots
and any backdrop transfers. Video and audio stay on YouTube. SQLite stores the
host claim and a daily aggregate reservation count. A cleanup alarm runs every
12 hours and clears ownership if the host is gone. There is no room directory.
The projector’s browser retains the queue and guest identity mapping.

## Free-tier guard

A shared Durable Object allocates blocks of 100 estimated requests across rooms.
Each upgrade uses one, and 20 incoming WebSocket messages use one. The default
80,000 per UTC day leaves headroom below the 100,000 daily Durable Object request
allowance. A partly used reservation may be lost when a room empties. The host
sees updates at reservation boundaries, 80% and 95% warnings, and automatic
fallback when another block would exceed the budget. Set REQUEST_BUDGET in
the Worker configuration to adjust the daily allowance in multiples of 100.

This estimates app traffic. Cloudflare tracks Worker invocations, duration,
storage, unrelated services and unsuccessful requests separately. Provider
limits may be reached earlier. Check the dashboard for actual account usage.
A failed upgrade also uses the WebRTC fallback. An outage or quota cannot
guarantee that two networks will allow WebRTC. The host remains usable locally.
The endpoint restricts browser origins, upgrade rate per IP and concurrent guests.
Origin checks cannot authenticate a custom client. Monitor for abuse.

## Tests

Use Node 24 and Wrangler 4.156.1 on PATH. Install the web/tools dependencies
and Playwright Chromium. Run `bash services/rooms/test.sh` from the repository.
It uses a local Worker and a local signaling broker. No Cloudflare token is needed.
