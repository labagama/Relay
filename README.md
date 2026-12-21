# Relay — Self-Hosted Discord Helpdesk & Community Ops Platform

Run your helpdesk, community tools and uptime monitors in one Docker container with SQLite storage and zero paywalls.

## Features

- **Live web inbox** lets staff claim, reply to and close Discord tickets in the browser, with private internal notes.
- **SLA alerts, auto-close and macros** help staff spot unanswered tickets, follow up on idle conversations and reuse replies.
- **Visual forum automation** configures starter reactions, staff resolution buttons and vote-based tagging or forwarding.
- **Multi-Type Tickets & Intake Forms:** Button or dropdown ticket panels, per-type category and staff role overrides, pre-ticket intake modals (up to 5 questions), `Claim` and `Close` buttons, configurable opener-can-close, and close-reason modals.
- **Hosted Dark-Mode Transcripts:** Saves XSS-escaped HTML transcripts to `DATA_DIR/transcripts/<token>.html` and serves them at `${PUBLIC_URL}/t/:token` with strict CSP headers (falls back to `.html` attachments when `PUBLIC_URL` is unset, with optional opener DMs).
- **Embedded Web Control Panel:** Plain HTML/CSS/JS dashboard served by Hono with Discord OAuth2 login and server-side SQLite sessions. Manage settings, ticket types, intake forms, panel publishing, transcripts, status monitors, and self-role panels.
- **HTTP and game uptime monitors** publish Discord status messages with latency, rolling 24-hour uptime and optional outage and recovery alerts. Relay keeps seven days of checks. In **Monitors & Roles**, add a public HTTP(S) endpoint or a Minecraft Java server. Checks run at least 60 seconds apart. HTTP checks time out after five seconds, reject private addresses and do not follow redirects. Expect status 200 by default or use 0 for any 2xx response.
  - Minecraft checks use `mcstatus.io` first and send the server address to `mcsrvstat.us` if the first check fails or reports offline. Either provider can confirm recovery immediately. The fallback can cache results for five minutes.
  - Both providers must report offline on three consecutive polls before Relay marks a server down. The first two failures and inconclusive results leave uptime and the last confirmed status unchanged. New monitors start as UNKNOWN until confirmed. An inconclusive poll resets the failure count. Minecraft latency measures the provider lookup time.
- **Persistent Self-Roles:** In **Monitors & Roles → Self-roles**, preview a panel with up to five buttons. Customize the accent, thumbnail, banner, footer, buttons per row, and each button’s label, emoji and color. Publishing checks both the bot’s and the publisher’s role hierarchy. The default 30-second cooldown applies per member and role across all panels in the server, including older messages and panels posted with `/roles panel`. Members can choose other roles immediately. Use **Save cooldown** to change the delay to 0–3600 seconds (0 disables it).
- **Turnkey Single-Container Docker:** Multi-stage `node:22-bookworm-slim` image (ARM64 & x86_64), non-root `node` user, named `relay_data:/app/data` volume, built-in `/health` check, log rotation, and optional Caddy HTTPS override.

## Discord Developer Portal Setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and add a **Bot**.
2. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** so ticket transcripts capture message text.
3. Copy your **Application ID** (`DISCORD_CLIENT_ID`), **Bot Token** (`DISCORD_TOKEN`), and **OAuth2 Client Secret** (`DISCORD_CLIENT_SECRET`).
4. Under **OAuth2 → Redirects**, add:
   ```text
   ${PUBLIC_URL}/auth/callback
   ```
   Example: `https://relay.example.com/auth/callback`
5. Invite Relay with the `bot` and `applications.commands` scopes and permissions to **View Channels**, **Send Messages**, **Embed Links**, **Attach Files**, **Read Message History**, **Manage Channels**, and **Manage Roles**. For forum automation, grant **Add Reactions** and **Send Messages in Threads**. Filtering reactions requires **Manage Messages**. Tagging, locking and archiving posts require **Manage Threads**.

## Ticket setup and access

- Choose a dedicated private text channel for transcript logs. Hide it from `@everyone` and give Relay and the intended staff access. Ticket channels cannot be used as logs. Save the channel in **Routing & Defaults** or with `/setup tickets`.
- Dashboard access requires current **Manage Server** or **Administrator** permission in a server where Relay is installed. Relay checks Discord when serving guild requests and live inbox events.
- Close tickets through Relay to save a transcript. If Discord cannot delete the channel after archiving, Relay retries on its next maintenance scan. Deleting a channel directly in Discord leaves no history for Relay to archive. Once Discord confirms deletion, Relay removes the ticket from the open queue.

## Docker Quickstart

1. **Configure `.env`:**
   ```bash
   cp .env.example .env
   ```
   Fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `PUBLIC_URL`, and a stable `SESSION_SECRET` (e.g. `openssl rand -hex 32`). Slash commands register automatically when `AUTO_REGISTER_COMMANDS=true`.

2. **Build and start Relay:**
   - **Option A — Existing reverse proxy (Caddy, Nginx, Cloudflare Tunnel):**
     ```bash
     docker compose up -d --build
     ```
     Relay binds to `${WEB_BIND_HOST:-127.0.0.1}:${PORT:-3000}` and stores SQLite + transcripts in the `relay_data` named volume. Proxy your domain to `127.0.0.1:3000`.
   - **Option B — Bundled Caddy automatic HTTPS:**
     Set `RELAY_DOMAIN` (e.g. `relay.example.com`) and `PUBLIC_URL=https://relay.example.com` in `.env`, point DNS at the host, then run:
     ```bash
     docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d --build
     ```

3. **Verify and sign in:**
   ```bash
   docker compose ps
   curl -fsS http://127.0.0.1:3000/health
   ```
   Open `${PUBLIC_URL}` in a browser and sign in with Discord. If you disabled auto-registration (`AUTO_REGISTER_COMMANDS=false`), sync commands manually with:
   ```bash
   docker compose run --rm relay node dist/register.js
   ```

## Slash Commands

| Command | Description | Required Permission |
| --- | --- | --- |
| `/help` | Private setup checklist and optional `topic` guides for tickets, roles, monitors and forums | None |
| `/ping` | Check whether Relay is responding | None |
| `/setup tickets` | Configure default ticket category, log channel, and staff role | `Administrator` |
| `/ticket panel` | Post a ticket panel (`buttons` or `select` layout) | `Manage Channels` |
| `/ticket add` | Invite a member to the current active ticket | Ticket opener or staff role |
| `/ticket remove` | Remove a member from the current active ticket | Ticket opener or staff role |
| `/ticket close` | Archive transcript and close the current ticket (optional reason) | Opener (if enabled) or staff role |
| `/r` | Send a saved reply in the current ticket | Ticket staff role or `Manage Channels` |
| `/status setup` | Add a monitor with `address` and optional `type` (minecraft by default or http), `expected_status`, `channel` and `alerts` | `Manage Channels` |
| `/status remove` | Remove a monitor by `id` from Monitors & Roles (optional for a single monitor) | `Manage Channels` |
| `/roles panel` | Post a self-role panel with up to 5 toggle buttons | `Manage Roles` |

## License

MIT
