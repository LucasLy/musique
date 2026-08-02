<p align="center">
  <img width="250" height="250" src="https://raw.githubusercontent.com/museofficial/muse/master/.github/logo.png">
</p>

> [!IMPORTANT]
> Muse is now community-maintained under the [`museofficial`](https://github.com/museofficial) organization. For Docker, use `ghcr.io/museofficial/muse` as the canonical image source. Docker Hub tags may be published as compatibility mirrors, but GHCR is the supported target for new deployments.

------

Muse is a **highly-opinionated midwestern self-hosted** Discord music bot **that doesn't suck**. It's made for small to medium-sized Discord servers/guilds (think about a group the size of you, your friends, and your friend's friends).

![Hero graphic](.github/hero.png)

## Features

- 🎥 Livestreams
- ⏩ Seeking within a song/video
- 💾 Local caching for better performance
- 📋 No vote-to-skip - this is anarchy, not a democracy
- ↔️ Autoconverts playlists / artists / albums / songs from Spotify
- ⭐ Users can save favorite queries for reuse
- 1️⃣ Muse instance supports multiple guilds
- 🔊 Configurable volume controls, including optional ducking when people speak
- ✍️ Written in TypeScript, easily extendable
- ❤️ Loyal Packers fan

## Running

Muse is written in TypeScript. You can either run Muse with Docker (recommended) or directly with Node.js. Both methods require the Discord and YouTube API keys below. Spotify keys are optional and enable Spotify URL conversion:

- `DISCORD_TOKEN` can be acquired [here](https://discordapp.com/developers/applications) by creating a 'New Application', then going to 'Bot'.
- `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` can be acquired [here](https://developer.spotify.com/dashboard/applications) with 'Create a Client ID'.
- `YOUTUBE_API_KEY` can be acquired by [creating a new project](https://console.developers.google.com) in Google's Developer Console, enabling the YouTube API, and creating an API key under credentials.

Muse will log a URL when run. Open this URL in a browser to invite Muse to your server. Muse will DM the server owner after it's added with setup instructions.

A 64-bit OS is required to run Muse.

### Versioning

The `master` branch acts as the developing / bleeding edge branch and is not guaranteed to be stable.

When running a production instance, I recommend that you use the [latest release](https://github.com/museofficial/muse/releases/).


### 🐳 Docker

There are a variety of image tags available:
- `:2`: versions >= 2.0.0
- `:2.1`: versions >= 2.1.0 and < 2.2.0
- `:2.1.1`: an exact version specifier
- `:latest`: whatever the latest version is
- `:yt-dlp-latest`: the latest release rebuilt with the newest available `yt-dlp`

(Replace empty config strings with correct values.)

```bash
docker run -it -v "$(pwd)/data":/data -e DISCORD_TOKEN='' -e SPOTIFY_CLIENT_ID='' -e SPOTIFY_CLIENT_SECRET='' -e YOUTUBE_API_KEY='' ghcr.io/museofficial/muse:latest
```

This starts Muse and creates a data directory in your current directory.

You can also store your tokens in an environment file and make it available to your container. By default, the container will look for a `/config` environment file. You can customize this path with the `ENV_FILE` environment variable to use with, for example, [docker secrets](https://docs.docker.com/engine/swarm/secrets/). 

**Docker Compose**:

```yaml
services:
  muse:
    image: ghcr.io/museofficial/muse:latest
    restart: always
    volumes:
      - ./muse:/data
      # Optional: mount YouTube-only cookies for age-restricted videos.
      # - ./youtube-cookies.txt:/run/secrets/youtube-cookies.txt:ro
    environment:
      - DISCORD_TOKEN=
      - YOUTUBE_API_KEY=
      - SPOTIFY_CLIENT_ID=
      - SPOTIFY_CLIENT_SECRET=
      # - YT_DLP_COOKIES_PATH=/run/secrets/youtube-cookies.txt
```

If you keep the same `DISCORD_TOKEN`, reuse the same `/data` volume, and point your Compose service at a newer image tag, Muse will come back up with the same bot identity and persisted database/cache.

### Node.js

**Prerequisites**:
* Node.js 22.12.0 or newer
* ffmpeg (4.1 or later)
* `yt-dlp` on your `PATH` (or set `YT_DLP_PATH` to its full path)

1. `git clone https://github.com/museofficial/muse.git && cd muse`
2. Copy `.env.example` to `.env` and populate with values
3. I recommend checking out a tagged release with `git checkout v[latest release]`
4. `yarn install` (or `npm i`)
5. `yarn start` (or `npm run start`)

**Note**: if you're on Windows, you may need to manually set the ffmpeg path. See [#345](https://github.com/museofficial/muse/issues/345) for details.

### Local validation

Run the behavior suite locally with:

```bash
npm test
```

## ⚙️ Additional configuration (advanced)

### Cache

By default, Muse limits the total cache size to around 2 GB. If you want to change this, set the environment variable `CACHE_LIMIT`. For example, `CACHE_LIMIT=512MB` or `CACHE_LIMIT=10GB`.

### yt-dlp

Muse now uses `yt-dlp` to resolve playable YouTube media URLs. In Docker, the image already includes it. For direct Node.js installs, either put `yt-dlp` on your `PATH` or set `YT_DLP_PATH` in your environment file.

Muse logs `YT_DLP_VERSION` on startup. Set `YT_DLP_AUTO_UPDATE=true` to make Muse try to update the configured `yt-dlp` installation before connecting to Discord. This works best with the Docker image's bundled virtualenv, or when `YT_DLP_PATH` points at a virtualenv or standalone `yt-dlp` executable that Muse can update.

Age-restricted videos require cookies from an age-verified YouTube account. Export a YouTube-only Netscape cookie file using the [official yt-dlp guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies), mount it outside `/data`, and set `YT_DLP_COOKIES_PATH` to its container path. Treat this file like a password. Muse copies it to a private per-extraction temporary file because yt-dlp updates the cookie jar while it runs, so the mounted source may remain read-only and concurrent guilds do not share a writable cookie file.

Current YouTube extraction also requires a supported JavaScript runtime. The Docker image includes the matching `yt-dlp-ejs` package and uses its bundled Node.js runtime. Direct installs should install `yt-dlp[default]` and provide Node.js 22 or newer.

The `ghcr.io/museofficial/muse:yt-dlp-latest` image is rebuilt on a schedule from the latest Muse release with the newest `yt-dlp` published to PyPI. Versioned refresh tags are also published as `:<muse-version>-yt-dlp-<yt-dlp-version>`.

### SponsorBlock

Muse can skip non-music segments at the beginning or end of a Youtube music video (Using [SponsorBlock](https://sponsor.ajay.app/)). It is disabled by default. If you want to enable it, set the environment variable `ENABLE_SPONSORBLOCK=true` or uncomment it in your .env.
Being a community project, the server may be down or overloaded. When it happen, Muse will skip requests to SponsorBlock for a few minutes. You can change the skip duration by setting the value of `SPONSORBLOCK_TIMEOUT`.

### Custom Bot Status

In the default state, Muse has the status "Online" and the text "Listening to Music". You can change the status through environment variables:

- `BOT_STATUS`:
  - `online` (Online)
  - `idle` (Away)
  - `dnd` (Do not Disturb)

- `BOT_ACTIVITY_TYPE`:
  - `PLAYING` (Playing XYZ)
  - `LISTENING` (Listening to XYZ)
  - `WATCHING` (Watching XYZ)
  - `STREAMING` (Streaming XYZ)

- `BOT_ACTIVITY`: the text that follows the activity type

- `BOT_ACTIVITY_URL` If you use `STREAMING` you MUST set this variable, otherwise it will not work! Here you write a regular YouTube or Twitch Stream URL.

#### Examples

**Muse is watching a movie and is DND**:
- `BOT_STATUS=dnd`
- `BOT_ACTIVITY_TYPE=WATCHING`
- `BOT_ACTIVITY=a movie`

**Muse is streaming Monstercat**:
- `BOT_STATUS=online`
- `BOT_ACTIVITY_TYPE=STREAMING`
- `BOT_ACTIVITY_URL=https://www.twitch.tv/monstercat`
- `BOT_ACTIVITY=Monstercat`

### Bot-wide commands

If you have Muse running in a lot of guilds (10+) you may want to switch to registering commands bot-wide rather than for each guild. (The downside to this is that command updates can take up to an hour to propagate.) To do this, set the environment variable `REGISTER_COMMANDS_ON_BOT` to `true`.

### Automatically turn down volume when people speak

You can configure the bot to automatically turn down the volume when people are speaking in the channel using the following commands:

- `/config set-reduce-vol-when-voice true` - Enable automatic volume reduction
- `/config set-reduce-vol-when-voice false` - Disable automatic volume reduction
- `/config set-reduce-vol-when-voice-target <volume>` - Set the target volume percentage when people speak (0-100, default is 20)

### App control API

Muse can expose an HTTP + WebSocket API in the same process, so a web or desktop app can control playback alongside the slash commands. Both surfaces drive the same player, so anything done in the app shows up in Discord and vice versa.

Every connection is authenticated as a specific Discord user through OAuth2, and every command is authorized against that user's roles in the target guild. The API is **disabled unless Discord OAuth2 is configured** — there is no unauthenticated mode.

#### Setting it up

In the [Discord developer portal](https://discord.com/developers/applications), under OAuth2, add **both** of these redirect URIs (adjust the origin if you set `API_PUBLIC_URL`):

```
http://127.0.0.1:3001/auth/callback
http://127.0.0.1:3001/auth/callback/desktop
```

They must match byte for byte, including the port and with no trailing slash. Then set:

```dotenv
DISCORD_CLIENT_ID=<Discord application ID>
DISCORD_CLIENT_SECRET=<server-only secret>
API_PUBLIC_URL=http://127.0.0.1:3001
APP_WEB_REDIRECT_URL=http://localhost:3000/
APP_DESKTOP_REDIRECT_URL=musique://auth/callback
API_HOST=127.0.0.1
API_PORT=3001
```

`musique://auth/callback` is **not** registered with Discord. Discord returns only to the
two HTTP callback URIs above; the bot then performs a second redirect to the installed
desktop app after it has validated state and issued a Muse session.

- `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` — from the same page. The secret stays server-side and is never sent to a client.
- `API_PUBLIC_URL` — origin the API is reachable at, used to build the redirect URIs. Defaults to `http://127.0.0.1:$API_PORT`.
- `APP_WEB_REDIRECT_URL` — where the browser lands after a web login. Required for the web flow.
- `APP_DESKTOP_REDIRECT_URL` — installed desktop app deep link. Defaults to `musique://auth/callback`.
- `API_PORT` — defaults to `3001`.
- `API_HOST` — defaults to `127.0.0.1`.
- `SESSION_TTL_SECONDS` — access-session lifetime, default `43200` (12 hours).
- `SESSION_REFRESH_TTL_SECONDS` — refresh lifetime, default `2592000` (30 days).

Only the `identify` and `guilds` scopes are requested. `guilds.members.read` is deliberately not requested: the bot resolves the caller's roles through its own gateway connection, which cannot be influenced by a client and is one fewer permission to justify.

> [!WARNING]
> Session and refresh tokens are sensitive bearer credentials: whoever obtains one can use
> its authority until it expires or is revoked. Plain HTTP and WebSocket traffic must only
> be used on loopback or a trusted development network. Keep `API_HOST=127.0.0.1` until a
> production deployment has HTTPS/WSS through a TLS-terminating reverse proxy. Removing the
> old shared secret does not make bearer tokens safe to send in clear text. The Discord
> client secret is backend-only and must never be shipped in a browser or Tauri bundle.

#### Logging in

Generate 32 random bytes in the client, encode them as 64 lowercase hexadecimal
characters, retain that value locally, then send the user to:

```text
GET /auth/login?mode=web|desktop&client_state=<64-char-hex>
```

The bot generates a separate OAuth state for Discord. Discord returns that server state
to `/auth/callback`; the bot consumes it once, exchanges the code server-side, and returns
the original client value as `state` in the second app redirect. The app must compare that
value with the one it retained before accepting the callback.

For a silent attempt add `silent=1`, which uses Discord's `prompt=none`. Only the exact
value `1` enables it. A clean `login_required` response means the app should retry the
ordinary interactive flow. Provider denials and failures return only an allowlisted error
plus client state; raw Discord descriptions and server state are never forwarded.

The user is redirected on with **Muse** session and refresh tokens — never Discord's:

- web: to `APP_WEB_REDIRECT_URL` with the token in the URL **fragment**, so it stays out of server logs and `Referer` headers
- desktop: to `APP_DESKTOP_REDIRECT_URL` with the tokens and client state in the query string

Clients present that token as `Authorization: Bearer <token>` on the WebSocket upgrade — not a cookie, so a desktop app that is not same-origin works. Browser WebSocket clients, which cannot set headers on an upgrade, may use `?access_token=` instead; prefer the header wherever possible.

Sessions expire and can be refreshed (`POST /auth/refresh` with `{"refreshToken": "..."}`, which rotates both tokens) or revoked (`POST /auth/logout`, which also closes any live socket on that session). Only the Discord user ID, display name, and avatar are stored — no email, and no Discord token.

#### Permissions

Capabilities are granted per Discord role, per guild, in the `GuildRoleCapability` table. A fresh guild has no rows and works immediately on these defaults:

- every guild member may **add to the queue**;
- anyone may **skip or remove a track they added themselves**, which no configuration can revoke;
- anyone with Discord's **Manage Server** permission may do everything.

Rows only ever *grant*; there is no deny rule, so a member's capabilities are the union of the defaults and every row matching a role they hold. There is no settings UI or configuration endpoint yet — the model and its enforcement exist, but rows have to be inserted by hand for now.

Each state snapshot carries the recipient's own effective capabilities so the client can disable controls it cannot use. That copy is **advisory**: the server re-derives and re-enforces permissions on every single command, and a client that ignores it just gets `FORBIDDEN` errors.

#### The wire contract

The contract lives in [`src/api/protocol.ts`](src/api/protocol.ts), including a `PROTOCOL_VERSION` sent on connect. That file has no imports, so it can be consumed directly by a client build. A client that does not recognise the version should refuse to operate rather than guess.

On connect the server sends `hello` — the resolved identity, the guilds the bot **and that user** share, and their current voice channel — followed by a state snapshot per guild, then a fresh snapshot whenever a guild's state changes. A socket only ever receives state for guilds its user is actually a member of. If membership changes while connected, a complete `scope` replacement tells the client which guild state to retain; capability-only changes trigger personalized replacement snapshots.

Snapshots carry `trackStartedAt`/`pausedAt` timestamps rather than a playback position — clients interpolate with the exported `getPositionMs()` helper, which keeps progress bars smooth between updates. Every track carries a stable `id`; use it as a rendering key and as the target of `remove`/`move`, since addressing tracks by position races against other clients changing the queue.

`voiceState` messages push the user's own voice channel as it changes, so the app can follow the server they are sitting in. Only the authenticated user's own movements are reported.

Alongside the socket: `GET /health` (unauthenticated), `GET /api/state` (snapshot scoped to the caller), and `GET /auth/session`.

The API only accepts commands for guilds both the bot and the caller are in. Playback commands that would need the bot to join a voice channel do not guess one: with no existing connection and no explicit `voiceChannelId`, the server replies with a `VOICE_CHANNEL_REQUIRED` error listing the available channels so the client can show a picker.

There is no shared-secret authentication path or development fallback. Every client must
complete Discord OAuth2 and use a server-issued session. Remove any old `API_SECRET`,
`ALLOW_LEGACY_SECRET`, `x-muse-api-secret`, or `?secret=` handling from client deployments.
