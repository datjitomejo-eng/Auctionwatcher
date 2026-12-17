# Auction Watcher

Pings a Discord channel when an item you're watching gets listed on the
Demand.gg Anime Pixel Legends auction house. Needs Node 18+ (and `npm install` for /track).

## Setup
1. In Discord: Server Settings → Integrations → Webhooks → New Webhook. Pick the channel, then Copy Webhook URL.
2. Copy `config.example.json` to `config.json` and paste the URL into `webhookUrl`.
3. Who to ping (optional): turn on Developer Mode (User Settings → Advanced), then right-click
   yourself → Copy User ID → `pingUserId`. For a role, right-click the role → Copy Role ID → `pingRoleId`.
4. Put the items you want in `items`.

## Items
Each entry is a name (part of the name works, case doesn't matter) or an object:
- `"Mantis Blades Skin"`: any listing of it
- `{ "name": "Frostfire Bow", "minGrade": "S" }`: grade S or better only
- `{ "name": "Mythic Token", "maxPrice": 500000 }`: current bid or buy-now at or under 500K gems
- add `"exact": true` to match the full name only

## Personal tracking with DMs (optional)
With a Discord bot token, anyone in your server can track items for themselves:
- `/track item:<name> min_grade:<grade> shiny:<only/no> max_price:<gems>`: DM me when it's listed
- `/untrack item:<one of yours>`
- `/mylist`

Replies are only visible to the person using the command, and alerts go to them by DM.
Each person can track up to `maxTracksPerUser` items (default 10). Lists are saved in `tracks.json`.

Setup: put the token in `botToken`, run `npm install` once, and restart the bot.
`allowedGuildIds` (server IDs) makes the bot leave any other server it's added to; leave it `[]` to skip that.

## Run
```
node bot.js --dry    # show what would ping right now, sends nothing
node bot.js --test   # send one test message to the webhook
node bot.js          # start watching
```
On start it skips what's already listed and only pings new listings. Set
`pingExistingOnStart` to `true` to get pinged for those too. Each listing pings once.

## Running on a host (Railway etc.)

config.json is not in GitHub because it holds secrets. On a host, set these
variables instead (they override config.json if both exist):

| Variable | What it is |
| --- | --- |
| `WEBHOOK_URL` | Discord webhook for the channel alerts (required) |
| `BOT_TOKEN` | Bot token, for /track and DMs |
| `ALLOWED_GUILD_IDS` | Server IDs, comma separated |
| `PING_USER_ID`, `PING_ROLE_ID` | Who the channel alerts ping |
| `PING_EVERYONE` | `true` or `false` |
| `INTERVAL_SECONDS` | Seconds between checks (default 30) |
| `MAX_TRACKS_PER_USER` | Default 10 |
| `ITEMS` | Optional JSON list of items; otherwise items.json is used |
| `DATA_DIR` | Folder for seen.json and tracks.json; point it at a volume (e.g. `/data`) so /track lists survive redeploys |

The channel item list lives in items.json (used when config.json has no items).

## World boss alerts

The bot DMs everyone who opted in when the world boss spawns (every 6 hours; the
boss stays up for 1 hour). Change the timing with `bossIntervalHours` and
`bossWindowMinutes` in config.json.

- `/bossalerts on` / `/bossalerts off`: get or stop the spawn DM
- `/bossnext`: when the next boss spawns (shown in your own time zone)
- `/bosssync next_in:5:18:44`: set the timer from the in-game "next in"
  countdown (server managers only). Use it if spawns ever drift.

The timer and the opted-in list are saved in boss.json.
