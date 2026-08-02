/**
 * Wire contract between the bot and any external control surface (the web/desktop app).
 *
 * This file is the shared contract with the frontend repo. Keep it free of imports so it
 * can be copied or symlinked into a client build without dragging in discord.js or Node
 * types. Everything here is types, constants, and pure functions.
 *
 * ## Vocabulary
 *
 * Muse's own `Player.getQueue()` returns **upcoming tracks only** — it excludes the
 * currently playing track and everything already played. That is the meaning of "queue"
 * in the Discord-facing UI ("3 songs in queue" means three still to come).
 *
 * This protocol deliberately does not use the word "queue" for any payload field, because
 * the app needs the whole picture. Instead:
 *
 *   - `tracks`       the entire backing array: played, current, and upcoming
 *   - `currentIndex` cursor into `tracks`; -1 when nothing is loaded
 *
 * So Muse's `getQueue()` is equivalent to `tracks.slice(currentIndex + 1)`, and the
 * count shown in Discord is `tracks.length - currentIndex - 1`. Track history is
 * `tracks.slice(0, currentIndex)` and is what `/unskip` walks back through.
 *
 * ## Playback position
 *
 * The server never sends a playback position. It sends timestamps, and clients
 * interpolate — see {@link PlaybackAnchor} and {@link getPositionMs}.
 *
 * ## Identity and authorization
 *
 * Every connection is authenticated as a specific Discord user, and every command is
 * authorized against that user's roles in the target guild, read from the bot's own view
 * of Discord. Nothing a client sends about who it is or what it may do is trusted.
 *
 * {@link GuildState.capabilities} tells the client what the caller may do so it can
 * disable controls it cannot use. That copy is **UX only** — the server re-derives and
 * re-enforces on every single command, and a client that ignores it simply gets errors.
 */

/**
 * Bumped on any breaking change to the message shapes below. Sent in {@link HelloMessage}
 * on connect; a client that does not recognise the value should refuse to operate rather
 * than guess.
 *
 * 2: Discord OAuth2 identity replaces the shared secret. Bearer session token on the
 *    handshake, per-user capabilities in every snapshot, stable per-entry track IDs
 *    (`remove`/`move` take IDs, not positions), and voice-state routing messages.
 */
export const PROTOCOL_VERSION = 2;

/**
 * Header carrying the session token on the WebSocket upgrade and on HTTP requests.
 * Standard bearer form: `Authorization: Bearer <token>`.
 */
export const AUTH_HEADER = 'authorization';

/**
 * Query parameter alternative to {@link AUTH_HEADER}, for browser WebSocket clients,
 * which cannot set headers on an upgrade. Carries the bare token with no `Bearer` prefix.
 *
 * Query strings leak into logs and proxy traces far more readily than headers do. Prefer
 * the header everywhere it is available.
 */
export const AUTH_QUERY_PARAM = 'access_token';

/** Prefix expected on {@link AUTH_HEADER}. */
export const BEARER_PREFIX = 'Bearer ';

export type PlaybackStatus = 'playing' | 'paused' | 'idle';

/** Which control surface requested a track. */
export type RequestSource = 'discord' | 'app';

/** Media provider a track is streamed from. Unrelated to {@link RequestSource}. */
export type TrackMediaSource = 'youtube' | 'hls';

export type LoopMode = 'off' | 'track' | 'tracks';

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * What a user is allowed to do in a guild. Granted per Discord role, per guild.
 *
 * Several player commands share one capability — the mapping is deliberately coarser
 * than the command list so the eventual settings UI stays comprehensible:
 *
 * | capability     | commands                                  |
 * |----------------|-------------------------------------------|
 * | `add`          | `add`                                     |
 * | `removeOwn`    | self-owned `remove` exemption             |
 * | `pause`        | `play`, `pause`                           |
 * | `skip`         | `skip`, `back`                            |
 * | `seek`         | `seek`, `seekForward`, `replay`           |
 * | `volume`       | `setVolume`                               |
 * | `removeOthers` | `remove`, when any target was added by someone else |
 * | `clear`        | `clear`, `stop`                           |
 * | `manageQueue`  | `move`, `shuffle`, `setLoop`              |
 * | `connection`   | `disconnect`                              |
 * | `managePermissions` | reserved for permission-management surfaces |
 *
 * Two rules are unconditional and cannot be revoked by configuration:
 *
 *   - Everyone may `add` and `removeOwn`.
 *   - Everyone may skip or remove **a track they added themselves**, regardless of
 *     whether they hold `skip` or `removeOthers`.
 */
export type Capability =
  | 'add'
  | 'removeOwn'
  | 'pause'
  | 'skip'
  | 'seek'
  | 'volume'
  | 'removeOthers'
  | 'clear'
  | 'manageQueue'
  | 'connection'
  | 'managePermissions';

/** Every capability, in a stable order suitable for rendering. */
export const CAPABILITIES: readonly Capability[] = [
  'add',
  'removeOwn',
  'pause',
  'skip',
  'seek',
  'volume',
  'removeOthers',
  'clear',
  'manageQueue',
  'connection',
  'managePermissions',
] as const;

/**
 * The caller's effective capabilities in one guild.
 *
 * Advisory: present so the client can grey out controls rather than offering actions
 * that will fail. The server never reads this back and enforces independently.
 */
export interface GuildCapabilities {
  /** Capabilities the caller holds, a subset of {@link CAPABILITIES}. */
  granted: Capability[];
  /** True when the caller has Discord's Manage Server permission here, which grants everything. */
  isGuildManager: boolean;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** The authenticated user. Only ever the caller's own identity — never another user's. */
export interface AuthenticatedUser {
  /** Discord user ID (snowflake). */
  userId: string;
  /** Global display name, falling back to the username. */
  displayName: string;
  /** Fully-qualified CDN URL, or null when the user has no custom avatar. */
  avatarUrl: string | null;
}

/**
 * Where a user currently is in voice, across every guild the bot shares with them.
 *
 * Discord only ever places a user in one voice channel at a time, so at most one entry
 * is present. An empty `guildId` means they are not in voice anywhere the bot can see.
 */
export interface VoiceLocation {
  guildId: string;
  voiceChannelId: string;
  voiceChannelName: string;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface PlaylistRef {
  title: string;
  source: string;
}

export interface Track {
  /**
   * Stable identity for this queue entry, unique across the process.
   *
   * Survives reordering, and is distinct for two copies of the same song added twice.
   * Use it as the React key, and as the target of `remove`/`move` — addressing tracks by
   * position races against other clients mutating the queue underneath you.
   */
  id: string;
  title: string;
  artist: string;
  /** For YouTube this is the bare video ID, not a full URL. */
  url: string;
  mediaSource: TrackMediaSource;
  /** Playable length in seconds, after any SponsorBlock trimming. */
  durationSeconds: number;
  /** Seconds trimmed from the start of the source media. */
  offsetSeconds: number;
  isLive: boolean;
  thumbnailUrl: string | null;
  playlist: PlaylistRef | null;
  /**
   * Discord user ID the request is attributed to. Always a valid snowflake.
   *
   * For app requests this is the authenticated user who added it, which is what makes
   * "you may always skip your own track" resolvable.
   */
  requestedBy: string;
  requestSource: RequestSource;
  /** Text channel the request came from, or null for app requests. */
  addedInChannelId: string | null;
}

/**
 * Timestamps to interpolate playback position from, rather than a pushed position.
 *
 * `trackStartedAt` is computed once when playback starts and once per seek, then shifted
 * by the paused duration on resume. It is *stable* across broadcasts: two consecutive
 * state messages for the same uninterrupted playback carry an identical value, so a
 * client's progress bar advances smoothly instead of jumping on every update.
 *
 * Use {@link getPositionMs} rather than reading these directly.
 */
export interface PlaybackAnchor {
  /** Epoch ms the current track would have begun at to be where it is now. Null when idle. */
  trackStartedAt: number | null;
  /** Epoch ms playback paused, or null while playing. */
  pausedAt: number | null;
}

/**
 * Current position within the playing track, in ms.
 *
 * @param anchor from {@link GuildState}
 * @param now epoch ms, injectable for tests; defaults to the client's clock
 * @returns position in ms, or null when nothing is loaded
 */
export function getPositionMs(anchor: PlaybackAnchor, now: number = Date.now()): number | null {
  if (anchor.trackStartedAt === null) {
    return null;
  }

  return Math.max(0, (anchor.pausedAt ?? now) - anchor.trackStartedAt);
}

export interface GuildState {
  guildId: string;
  guildName: string;
  status: PlaybackStatus;
  /** Full backing array — played, current, and upcoming. See the note at the top of this file. */
  tracks: Track[];
  /** Cursor into {@link tracks}; -1 when no track is loaded. */
  currentIndex: number;
  anchor: PlaybackAnchor;
  /** Volume actually applied right now, 0-100. Reflects ducking while it is active. */
  effectiveVolume: number;
  /** Volume the user asked for, 0-100, ignoring ducking. */
  requestedVolume: number;
  /** True while volume is temporarily reduced because someone is speaking. */
  isDucking: boolean;
  loopMode: LoopMode;
  isConnected: boolean;
  voiceChannelId: string | null;
  /**
   * What the *recipient of this message* may do here. Per-user: two clients watching the
   * same guild receive different values. Advisory only — see the note at the top of this file.
   */
  capabilities: GuildCapabilities;
}

export interface GuildSummary {
  guildId: string;
  guildName: string;
}

export interface VoiceChannelSummary {
  id: string;
  name: string;
  /** Non-bot members currently in the channel. */
  memberCount: number;
}

// ---------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------

/**
 * Commands map one-to-one onto the player methods the slash commands call. There is no
 * separate implementation behind any of these: `/skip` and a `skip` command run the same
 * code, so a behavioural difference between the two surfaces is a bug.
 *
 * Every command is authorized against the caller's roles in `guildId` before it reaches
 * the player. See {@link Capability} for the command-to-capability mapping.
 */
export type ClientCommand =
  /** Resume, or start playing the current track. Same path as `/resume`. Needs `pause`. */
  | {action: 'play'}
  /** Same path as `/pause`. Needs `pause`. */
  | {action: 'pause'}
  /**
   * Same path as `/skip` / `/next`. Needs `skip`, unless the caller added the currently
   * playing track, in which case skipping exactly one track is always allowed.
   */
  | {action: 'skip'; count?: number}
  /** Same path as `/unskip`. Needs `skip`. */
  | {action: 'back'}
  /** Absolute seek within the current track. Same path as `/seek`. Needs `seek`. */
  | {action: 'seek'; positionSeconds: number}
  /** Relative seek. Same path as `/fseek`. Needs `seek`. */
  | {action: 'seekForward'; deltaSeconds: number}
  /** Same path as `/replay`. Needs `seek`. */
  | {action: 'replay'}
  /**
   * Same path as `/play`. If the bot is not already in a voice channel, `voiceChannelId`
   * is required — the server will not pick one on the caller's behalf, and responds with
   * {@link ErrorCode.VOICE_CHANNEL_REQUIRED} so the client can show a channel picker.
   *
   * Needs `add`, which every guild member holds by default.
   */
  | {
    action: 'add';
    query: string;
    voiceChannelId?: string;
    immediate?: boolean;
    shuffleAdditions?: boolean;
    shouldSplitChapters?: boolean;
    skipCurrentTrack?: boolean;
  }
  /** Same path as `/clear`: drops everything except the current track. Needs `clear`. */
  | {action: 'clear'}
  /**
   * Remove specific tracks by {@link Track.id}. Unknown IDs are an error rather than a
   * silent no-op, so a stale client cannot quietly delete the wrong thing.
   *
   * Needs `removeOthers`, unless every target was added by the caller.
   */
  | {action: 'remove'; trackIds: string[]}
  /**
   * Reorder. The track to move is addressed by {@link Track.id}; the destination is a
   * 1-based slot among upcoming tracks, which is what a drag-and-drop list produces.
   *
   * Same underlying player call as `/move`. Needs `manageQueue`.
   */
  | {action: 'move'; trackId: string; toPosition: number}
  /** Same path as `/shuffle`: shuffles upcoming tracks only. Needs `manageQueue`. */
  | {action: 'shuffle'}
  /** Same path as `/volume`. Needs `volume`. */
  | {action: 'setVolume'; level: number}
  /** Same paths as `/loop` and `/loop-queue`. Needs `manageQueue`. */
  | {action: 'setLoop'; mode: LoopMode}
  /** Same path as `/disconnect`: pause and leave, keeping the tracks. Needs `connection`. */
  | {action: 'disconnect'}
  /** Same path as `/stop`: disconnect and drop all tracks. Needs `clear`. */
  | {action: 'stop'};

export interface CommandMessage {
  type: 'command';
  /** Correlation ID echoed back in {@link AckMessage} or {@link ErrorMessage}. */
  id: string;
  guildId: string;
  command: ClientCommand;
}

export interface PingMessage {
  type: 'ping';
  id?: string;
}

export type ClientMessage = CommandMessage | PingMessage;

// ---------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------

/**
 * First message on every connection, before any state.
 *
 * `guilds` is already filtered to guilds the authenticated user is actually a member of.
 * A guild the bot is in but the user is not never appears here, and no state for it is
 * ever sent on this connection.
 */
export interface HelloMessage {
  type: 'hello';
  protocolVersion: number;
  /** The bot's own user ID. */
  botUserId: string;
  /** Who the server decided you are, resolved from the session token. */
  user: AuthenticatedUser;
  /** Guilds shared by the bot and the authenticated user. */
  guilds: GuildSummary[];
  /** Where the user is sitting in voice right now, or null. Followed by {@link VoiceStateMessage} updates. */
  voice: VoiceLocation | null;
  /** Epoch ms the session token expires. Refresh before this or the socket is closed. */
  sessionExpiresAt: number;
}

/**
 * A full snapshot for one guild. Sent for every shared guild on connect, then again
 * whenever that guild's state changes. Always complete — never a patch.
 *
 * `state.capabilities` is specific to the receiving connection.
 */
export interface StateMessage {
  type: 'state';
  state: GuildState;
}

/**
 * Replaces the connection's visible guild set after membership changes.
 *
 * Clients must discard state for guilds absent from this complete replacement list.
 * Fresh state snapshots for every remaining guild follow immediately.
 */
export interface ScopeMessage {
  type: 'scope';
  guilds: GuildSummary[];
}

/**
 * The authenticated user moved between voice channels, or left voice entirely.
 *
 * This is how the app follows the server someone is sitting in without polling. Only the
 * authenticated user's own voice state is reported; other members' movements are not.
 */
export interface VoiceStateMessage {
  type: 'voiceState';
  voice: VoiceLocation | null;
}

export interface AckMessage {
  type: 'ack';
  id: string;
}

export enum ErrorCode {
  /**
   * Missing, malformed, expired, or revoked session token. Sent as an HTTP 401 on the
   * upgrade, and as a close frame if a live session expires or is revoked mid-connection.
   */
  UNAUTHORIZED = 'UNAUTHORIZED',
  /** Message was not valid JSON, or did not match any known shape. */
  BAD_REQUEST = 'BAD_REQUEST',
  /**
   * The bot is not in that guild, it is not cached yet, **or the authenticated user is
   * not a member of it**. Deliberately one code: which of the three it is would tell an
   * unauthorized caller whether a guild exists.
   */
  GUILD_UNAVAILABLE = 'GUILD_UNAVAILABLE',
  /** The caller is a member of the guild but lacks the capability this command needs. */
  FORBIDDEN = 'FORBIDDEN',
  /**
   * A play/add command arrived while the bot was not in a voice channel and the client
   * did not say which one to join. `data.voiceChannels` lists the options to offer.
   * The server never guesses a channel.
   */
  VOICE_CHANNEL_REQUIRED = 'VOICE_CHANNEL_REQUIRED',
  /** A referenced {@link Track.id} is not in the queue — usually a stale client view. */
  UNKNOWN_TRACK = 'UNKNOWN_TRACK',
  /** The player rejected the command. `message` is the player's own text, as Discord would show it. */
  COMMAND_FAILED = 'COMMAND_FAILED',
}

export interface ErrorMessage {
  type: 'error';
  /** Correlation ID, when the error is a response to a specific command. */
  id?: string;
  code: ErrorCode;
  message: string;
  data?: {
    /** Present on {@link ErrorCode.VOICE_CHANNEL_REQUIRED}. */
    voiceChannels?: VoiceChannelSummary[];
    /** Present on {@link ErrorCode.FORBIDDEN}: the capability the caller was missing. */
    requiredCapability?: Capability;
    /** Present on {@link ErrorCode.UNKNOWN_TRACK}: the IDs that could not be resolved. */
    unknownTrackIds?: string[];
  };
}

export interface PongMessage {
  type: 'pong';
  id?: string;
}

export type ServerMessage =
  | HelloMessage
  | ScopeMessage
  | StateMessage
  | VoiceStateMessage
  | AckMessage
  | ErrorMessage
  | PongMessage;

// ---------------------------------------------------------------------------
// HTTP auth endpoints
// ---------------------------------------------------------------------------

/**
 * Where the app sends a browser to begin login. Redirects onward to Discord.
 *
 * Query parameters:
 *   - `mode=web|desktop` (web by default): selects the fixed configured second-hop target
 *   - `client_state=<64 lowercase hex characters>` (required): 32 random bytes generated
 *     and retained by the app, then returned as `state` in the final app redirect
 *   - `silent=1` (optional): asks Discord for `prompt=none`; every other value remains an
 *     interactive `prompt=consent` login
 *
 * `client_state` is never sent to Discord as its OAuth state. The bot separately creates
 * an unguessable, single-use server state for the Discord round trip and stores the client
 * state inside that pending transaction. This lets the bot validate Discord's callback
 * and the app independently validate the final browser/deep-link callback.
 */
export const AUTH_LOGIN_PATH = '/auth/login';

/**
 * Discord redirects back here with `?code=&state=`. Registered in the Discord developer
 * portal. The code-for-token exchange happens entirely server-side; the Discord access
 * token is never sent to a client.
 *
 * On success the user is redirected onward with **Muse** access/refresh tokens, their
 * expiry timestamps, and `state=<original client_state>`:
 *   - web: in the configured web app URL **fragment**, so credentials are not sent to its
 *     server or written to ordinary access logs
 *   - desktop: in the configured app deep-link query string
 *
 * A valid Discord denial redirects through the same trusted second hop with only an
 * allowlisted `error` and the client state. A `silent=1` login commonly returns
 * `login_required`; the app can then retry interactively. Invalid, expired, replayed, or
 * mode-mismatched server state remains a direct 4xx and is never redirected to the app.
 */
export const AUTH_CALLBACK_PATH = '/auth/callback';

/** Desktop variant of {@link AUTH_CALLBACK_PATH}. Same exchange, different landing hop. */
export const AUTH_CALLBACK_DESKTOP_PATH = '/auth/callback/desktop';

/** `POST` a refresh token as `{refreshToken}` to get a new session. Rotates both tokens. */
export const AUTH_REFRESH_PATH = '/auth/refresh';

/** `POST` with a bearer session token to revoke it immediately. Also closes live sockets. */
export const AUTH_LOGOUT_PATH = '/auth/logout';

/** `GET` with a bearer session token; returns {@link SessionInfoResponse}. */
export const AUTH_SESSION_PATH = '/auth/session';

/** Scopes requested from Discord. Deliberately minimal — see the README. */
export const OAUTH_SCOPES = ['identify', 'guilds'] as const;

/** Body of a successful token exchange or refresh. */
export interface SessionTokenResponse {
  /** Bearer token for the WebSocket handshake and HTTP calls. Opaque; do not parse. */
  accessToken: string;
  /** Epoch ms {@link accessToken} stops working. */
  expiresAt: number;
  /** Single-use token for {@link AUTH_REFRESH_PATH}. Rotated on every refresh. */
  refreshToken: string;
  /** Epoch ms {@link refreshToken} stops working. After this, log in again. */
  refreshExpiresAt: number;
  user: AuthenticatedUser;
}

export interface SessionInfoResponse {
  user: AuthenticatedUser;
  expiresAt: number;
  guilds: GuildSummary[];
}
