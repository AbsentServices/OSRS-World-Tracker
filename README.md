# OSRS World Population & Activity Tracker

![Banner](/images/osrs-world-banner.png)

A real-time Old School RuneScape world monitoring system featuring WebSockets, a live Tailwind CSS dashboard, daily record leaderboards, SQLite-backed webhook configurations, and configurable Discord role alerts.

## Features
- **Real-Time WebSockets:** Pushes server population shifts, live activity logs, and population trends directly to connected browser clients.
- **Historical Peak & Low Records (Leaderboards):** Tracks daily peak concurrent players, the quietest world, and the most volatile world with automatic daily resets.
- **Interactive World Overview:** Search, sort, and filter worlds by region (`US`, `UK`, `GER`, `AUS`), capacity (`1500+`), or pinned favorites, with one-click `::hop <world>` clipboard copying and a **Pinned Quick-Hop Bar**.
- **Live Feed & Browser Alerts:** Includes pause/resume and clear controls for the live event feed, plus optional browser notifications and Web Audio chimes on sudden world drops.
- **Custom Discord Webhook Filters & Role Pings:** Supports separate webhook endpoints, thresholds, and `<@&ROLE_ID>` role mentions for login spikes (`LOGIN`) and sudden mass drops / potential world crashes (`CRASH_DROP`).
- **Multi-Admin Webhook Settings Modal:** Password-protected (`x-admin-key`) settings panel backed by SQLite (`tracker.db`) so multiple co-owners or moderators can view and update webhooks, role IDs, and thresholds without editing `.env` or restarting the server.

![Website](/images/website.png)
![Discordwebhook](/images/discordwebhook.png)

## Setup

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure `.env`
Create a `.env` file in the project root with your settings:

```env
PORT=4000
HOST=0.0.0.0
POLL_INTERVAL_MS=30000
ALERT_THRESHOLD=10

# Admin key used to unlock the ⚙️ Webhooks settings modal in the dashboard
ADMIN_API_KEY=your-secret-admin-key

# Default / fallback Discord webhook URL
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...

# Optional: Dedicated webhooks and Discord Role IDs per event type
DISCORD_SPIKE_WEBHOOK=https://discord.com/api/webhooks/...
DISCORD_SPIKE_ROLE_ID=

DISCORD_CRASH_WEBHOOK=https://discord.com/api/webhooks/...
DISCORD_CRASH_ROLE_ID=
```

> **Note:** On first boot, `db.js` automatically creates `tracker.db` and seeds it using the webhook URLs, role IDs, and thresholds defined in your `.env` file. Subsequent edits made through the **⚙️ Webhooks** modal in the web UI are persisted in `tracker.db`.

### 3. Run the Server
```bash
node server.js
```

Open `http://localhost:4000` (or your configured `HOST:PORT`) in your browser.

## Disclaimer
Old School RuneScape is a trademark of Jagex Ltd. This project is not affiliated with or endorsed by Jagex Ltd.