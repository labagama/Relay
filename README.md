# Relay — Self-Hosted Discord Helpdesk & Community Ops Platform

Run your helpdesk, community tools and uptime monitors in one Docker container with SQLite storage and zero paywalls.

## Features

- **Live web inbox** lets staff claim, reply to and close Discord tickets in the browser, with private internal notes.
- **SLA alerts, auto-close and macros** help staff spot unanswered tickets, follow up on idle conversations and reuse replies.
- **Visual forum automation** configures starter reactions, staff resolution buttons and vote-based tagging or forwarding.
- **Multi-Type Tickets & Intake Forms:** Button or dropdown ticket panels, per-type category and staff role overrides, pre-ticket intake modals (up to 5 questions), `Claim` and `Close` buttons, configurable opener-can-close, and close-reason modals.
- **Hosted Dark-Mode Transcripts:** Saves XSS-escaped HTML transcripts to `DATA_DIR/transcripts/<token>.html` and serves them at `${PUBLIC_URL}/t/:token` with strict CSP headers (falls back to `.html` attachments when `PUBLIC_URL` is unset, with optional opener DMs).
- **Embedded Web Control Panel:** Plain HTML/CSS/JS dashboard served by Hono with Discord OAuth2 login and server-side SQLite sessions. Manage settings, ticket types, intake forms, panel publishing, transcripts, status monitors, and self-role panels.
- **HTTP and game uptime monitors** publish Discord status messages with latency, rolling 24-hour uptime and optional outage and recovery alerts. Relay keeps seven days of checks. In **Monitors**, add a public HTTP(S) endpoint or a Minecraft Java server. Checks run at least 60 seconds apart. HTTP checks time out after five seconds, reject private addresses and do not follow redirects. Expect status 200 by default or use 0 for any 2xx response.
  - Minecraft checks use `mcstatus.io` first and send the server address to `mcsrvstat.us` if the first check fails or reports offline. Either provider can confirm recovery immediately. The fallback can cache results for five minutes.
  - Both providers must report offline on three consecutive polls before Relay marks a server down. The first two failures and inconclusive results leave uptime and the last confirmed status unchanged. New monitors start as UNKNOWN until confirmed. An inconclusive poll resets the failure count. Minecraft latency measures the provider lookup time.
- **Persistent Self-Roles:** In **Self-roles**, preview a panel with up to five buttons. Customize the accent, thumbnail, banner, footer, buttons per row, and each button’s label, emoji and color. Publishing checks both the bot’s and the publisher’s role hierarchy. The default 30-second cooldown applies per member and role across all panels in the server, including older messages and panels posted with `/roles panel`. Members can choose other roles immediately. Use **Save cooldown** to change the delay to 0–3600 seconds (0 disables it).
- **Turnkey Single-Container Docker:** Multi-stage `node:22-bookworm-slim` image (ARM64 & x86_64), non-root `node` user, named `relay_data:/app/data` volume, built-in `/health` check, log rotation, and optional Caddy HTTPS override.

## Before you start

Use Docker Engine with Docker Compose v2 or newer. Run the commands below from the repository root. For a public dashboard, choose an HTTPS origin such as `https://relay.example.com`. Relay serves routes at the domain root, so leave off any path and trailing slash.

For a bot-only installation, set `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` and skip the OAuth redirect and proxy steps. Leave `PUBLIC_URL` and `DISCORD_CLIENT_SECRET` blank. The HTTP server still runs, login is disabled, and transcripts are sent as HTML attachments.

## Discord Developer Portal Setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) and add a **Bot**.
2. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** so ticket transcripts capture message text.
3. Copy your **Application ID** (`DISCORD_CLIENT_ID`), **Bot Token** (`DISCORD_TOKEN`), and **OAuth2 Client Secret** (`DISCORD_CLIENT_SECRET`).
4. Under **OAuth2 → Redirects**, add:
   ```text
   ${PUBLIC_URL}/auth/callback
   ```
   Example: `https://relay.example.com/auth/callback`
5. Invite Relay with the `bot` and `applications.commands` scopes and permissions to **View Channels**, **Send Messages**, **Embed Links**, **Attach Files**, **Read Message History**, **Manage Channels**, and **Manage Roles**. For forum automation, grant **Add Reactions** and **Send Messages in Threads**. Filtering reactions requires **Manage Messages**. Tagging, locking and archiving posts require **Manage Threads**. The dashboard’s invite link asks for all of these. Relay does not need **Administrator**.

## Docker Quickstart

1. **Configure `.env`:**
   ```bash
   cp -n .env.example .env
   ```
   This preserves an existing `.env`. For the dashboard, fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `PUBLIC_URL`, and a stable `SESSION_SECRET` (e.g. `openssl rand -hex 32`). Slash commands register automatically when `AUTO_REGISTER_COMMANDS=true` (default). Leave `DEV_GUILD_ID` blank for global commands or set it to one test server ID.

2. **Build and start Relay:**
   - **Option A — Bot only or existing reverse proxy:**
     ```bash
     docker compose up -d --build
     ```
     Relay binds to `${WEB_BIND_HOST:-127.0.0.1}:${PORT:-3000}` and stores SQLite + transcripts in the `relay_data` named volume. For the dashboard, point a proxy running on the host at `127.0.0.1:3000` with the default settings.
   - **Option B — Bundled Caddy automatic HTTPS:**
     Set `RELAY_DOMAIN` (e.g. `relay.example.com`) and `PUBLIC_URL=https://relay.example.com` in `.env`, point DNS at the host and make TCP ports 80 and 443 available to Caddy. Run the following command and use both `-f` flags for subsequent Compose commands, including `ps` and `down`.
     ```bash
     docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d --build
     ```

3. **Verify and sign in:**
   ```bash
   docker compose ps
   curl -fsS http://127.0.0.1:3000/health
   ```
   Adjust the address if you changed `WEB_BIND_HOST` or `PORT`. Expect `{"ok":true,"botReady":true}` once Discord connects. Docker checks HTTP availability only. If `botReady` stays false or Relay restarts, check `docker compose logs --tail 100 relay` for login errors and verify the bot token and Message Content Intent.

   For the dashboard, open your configured `PUBLIC_URL` and sign in with Discord. A 503 from `/auth/login` means the public URL or client secret is missing. If Discord rejects the redirect, check that the registered URL exactly matches your origin plus `/auth/callback`.

   If you disabled auto-registration (`AUTO_REGISTER_COMMANDS=false`), sync commands manually with the following command.
   ```bash
   docker compose run --rm relay node dist/register.js
   ```

   Run `/ping` in Discord and expect a private `Pong!` reply. Use `/help` for the setup checklist.

## Ticket setup and access

1. Create a ticket category, a dedicated staff role and a private text channel for transcript logs. Hide the log from `@everyone` and give Relay and staff access. An existing ticket channel cannot serve as the log.
2. As an administrator, run `/setup tickets` with all three selections or save them in **Routing & Defaults**. Relay adds **General Support** if there are no ticket types. Customize questions and routing under **Ticket Types**.
3. Run `/ticket panel` in a channel members can see. Customize the accent color, footer, thumbnail and banner there or preview them in **Publish Panel** on the dashboard. Use HTTPS image URLs. The command includes all ticket types, up to 25. For more types, use **Publish Panel** on the dashboard to split them across panels.
4. Open a test ticket, send a message, then have staff run `/ticket close`. Confirm the private log receives the transcript. Anyone with a hosted transcript link can read the conversation, so share links only with intended readers.

- By default, only current **Manage Server** or **Administrator** members can use the dashboard. Only these members can configure Relay or delegate access.
- Close tickets through Relay to save a transcript. If Discord cannot delete the channel after archiving, Relay retries on its next maintenance scan. Deleting a channel directly in Discord leaves no history for Relay to archive. Once Discord confirms deletion, Relay removes the ticket from the open queue.

### Approve servers

Hosting Relay for other people? Set `OWNER_IDS` in `.env` to your Discord user ID (separate several with commas) and restart. New servers then do nothing until an owner approves them. Relay messages the owners when one is added. Approve it at `PUBLIC_URL/admin`, where you can also turn Relay off in a server or make it leave. Servers already using Relay stay approved. Leave `OWNER_IDS` blank to allow every server.

### Delegate support access

In **Tickets → Configuration → Routing & macros → Delegated support access**, select the default staff role or a ticket type’s staff override. Choose permissions and select **Save access**. Staff can refresh the dashboard to discover their server.

- **Inbox** permits ticket actions, private notes and mentions, including bulk actions.
- **Archive** permits closed-ticket search, transcript links and private history.
- **Overview** permits scoped counts and reports without granting access to conversations.

Each permission applies only to tickets routed to that same role. A type override replaces the default. Members need **View Channel** and **Read Message History** in Discord. A missing channel stays hidden unless you explicitly include deleted channels for Archive or reports and Relay recorded successful deletion after this upgrade. Tickets whose type is removed after this upgrade are manager-only. Legacy tickets without a type use the default role. Public transcript links continue to work for anyone with the link.

To roll back, select **Revoke** for each grant. No restart or database restore is needed. Removing a member’s role or removing Relay from the server also ends access. Relay checks membership on each request and before delivering live events, with idle streams checked every 25 seconds.

## Run without Docker

Use Node.js 22 and configure `.env` as above. From the repository root, run

```bash
npm ci
npm run build
npm start
```

Local storage defaults to `./data`. Use `npm run dev` for watch mode or `npm run register` for manual command registration. Stop the Docker instance before running another copy with the same token.

## Slash Commands

| Command | Description | Required Permission |
| --- | --- | --- |
| `/help` | Private setup checklist and optional `topic` guides for tickets, roles, monitors and forums | None |
| `/ping` | Check whether Relay is responding | None |
| `/setup tickets` | Configure default ticket category, log channel, and staff role | `Administrator` |
| `/ticket panel` | Post a ticket panel (`buttons` or `select` layout) | `Manage Channels` |
| `/ticket add` | Invite a member to the current active ticket | Ticket opener, staff role or administrator |
| `/ticket remove` | Remove a member from the current active ticket | Ticket opener, staff role or administrator |
| `/ticket close` | Archive transcript and close the current ticket (optional reason) | Opener (if enabled), staff role or administrator |
| `/r` | Send a saved reply in the current ticket | Ticket staff role or `Manage Channels` |
| `/status setup` | Add a monitor with `address` and optional `type` (minecraft by default or http), `expected_status`, `channel` and `alerts` | `Manage Channels` |
| `/status remove` | Remove a monitor by `id` from Monitors (optional for a single monitor) | `Manage Channels` |
| `/roles panel` | Post a self-role panel with up to 5 toggle buttons | `Manage Roles` |

## License

MIT
