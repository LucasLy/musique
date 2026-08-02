import {createServer, IncomingMessage, Server as HttpServer, ServerResponse} from 'http';
import {Duplex} from 'stream';
import {URL} from 'url';
import {RawData, WebSocket, WebSocketServer} from 'ws';
import {Client, Guild, VoiceState} from 'discord.js';
import Player from '../services/player.js';
import PlayerManager from '../managers/player.js';
import debug from '../utils/debug.js';
import ApiCommandHandler, {
  ForbiddenError,
  GuildUnavailableError,
  UnknownTrackError,
  VoiceChannelRequiredError,
} from './commands.js';
import DiscordOAuth, {OAuthError, parseClientState, parseRedirectMode, PendingState, RedirectMode} from './auth/oauth.js';
import SessionStore from './auth/sessions.js';
import {findVoiceLocation, serializeGuildState} from './serialize.js';
import {
  AUTH_CALLBACK_DESKTOP_PATH,
  AUTH_CALLBACK_PATH,
  AUTH_LOGIN_PATH,
  AUTH_LOGOUT_PATH,
  AUTH_QUERY_PARAM,
  AUTH_REFRESH_PATH,
  AUTH_SESSION_PATH,
  AuthenticatedUser,
  BEARER_PREFIX,
  ClientMessage,
  ErrorCode,
  GuildCapabilities,
  GuildState,
  PROTOCOL_VERSION,
  ServerMessage,
  VoiceLocation,
} from './protocol.js';

/**
 * Window for collapsing a burst of player events into one broadcast. Operations like
 * stop() fire connectionChange, queueChange and trackChange synchronously; clients only
 * care about where things landed.
 */
const COALESCE_MS = 25;

/**
 * Ducking fires on every voice-activity transition, which in a busy channel is far faster
 * than any UI needs. Volume changes from ducking wait this long before going out.
 */
const DUCKING_DEBOUNCE_MS = 1_000;

const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * How often a live connection re-resolves which guilds it can see and what it may do
 * there. This bounds how long a role or membership change takes to show up in the UI;
 * command *enforcement* is always resolved per request and is never this stale.
 */
const CONNECTION_REFRESH_MS = 60_000;

/** Expired session rows cannot be refreshed and are safe to delete periodically. */
const SESSION_CLEANUP_MS = 60 * 60 * 1000;

/** Close code for a session that expired or was revoked while the socket was open. */
const CLOSE_SESSION_ENDED = 4001;

/** A frame arrives as a Buffer, an ArrayBuffer, or a list of Buffers depending on fragmentation. */
const decodeFrame = (data: RawData): string => {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }

  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }

  return Buffer.from(data).toString('utf8');
};

type PendingKind = 'normal' | 'ducking';

interface PendingBroadcast {
  timer: NodeJS.Timeout;
  kind: PendingKind;
}

/**
 * Everything the server knows about one open socket.
 *
 * `visibleGuilds` is the authorization boundary for *reads*: a guild absent from this map
 * is never serialized to this socket, so state for a guild the user is not in cannot leak
 * even if some future code path forgets to filter. Writes are gated separately and
 * independently, per command, in {@link ApiCommandHandler.authorizeGuild}.
 */
interface Connection {
  socket: WebSocket;
  user: AuthenticatedUser;
  sessionId: string;
  /** Epoch ms this connection's session expires. */
  expiresAt: number;
  /** Maps a guild ID to the user's capabilities there. Advisory copy, refreshed on a timer. */
  visibleGuilds: Map<string, GuildCapabilities>;
  voice: VoiceLocation | null;
}

export interface ApiServerOptions {
  port: number;
  host: string;
  /** Where the browser lands after a web login. Empty disables the web redirect style. */
  webRedirectUrl: string;
  /** Where the desktop app is handed its session. */
  desktopRedirectUrl: string;
}

export interface ApiServerDeps {
  options: ApiServerOptions;
  client: Client;
  playerManager: PlayerManager;
  handler: ApiCommandHandler;
  sessions: SessionStore;
  oauth: DiscordOAuth;
}

export default class ApiServer {
  private readonly httpServer: HttpServer;
  private readonly wss: WebSocketServer;
  private readonly handler: ApiCommandHandler;
  private readonly pending = new Map<string, PendingBroadcast>();
  private readonly liveSockets = new WeakSet<WebSocket>();
  private readonly connections = new Map<WebSocket, Connection>();
  private heartbeat: NodeJS.Timeout | undefined;
  private connectionRefresh: NodeJS.Timeout | undefined;
  private sessionCleanup: NodeJS.Timeout | undefined;

  private readonly options: ApiServerOptions;
  private readonly client: Client;
  private readonly playerManager: PlayerManager;
  private readonly sessions: SessionStore;
  private readonly oauth: DiscordOAuth;
  private readonly webOrigin: string | null;

  constructor(deps: ApiServerDeps) {
    const {options} = deps;
    this.options = options;
    this.client = deps.client;
    this.playerManager = deps.playerManager;
    this.handler = deps.handler;
    this.sessions = deps.sessions;
    this.oauth = deps.oauth;
    this.webOrigin = options.webRedirectUrl === '' ? null : new URL(options.webRedirectUrl).origin;
    this.httpServer = createServer((request, response) => {
      void this.handleHttpRequest(request, response);
    });
    this.wss = new WebSocketServer({noServer: true});
  }

  async start(): Promise<void> {
    await this.sessions.pruneExpired();

    this.playerManager.onPlayerCreated(player => {
      this.subscribeToPlayer(player);
    });

    // Authentication belongs in the HTTP upgrade handler: the ws docs discourage
    // verifyClient outright.
    this.httpServer.on('upgrade', (request, socket, head) => {
      void this.handleUpgrade(request, socket, head);
    });

    this.wss.on('wsClientError', (error, socket) => {
      debug(`API websocket client error: ${error.message}`);
      socket.destroy();
    });

    // Independent of the player's own voiceStateUpdate handler, which bails early when
    // the bot is not connected — this one has to fire for every move, connected or not.
    this.client.on('voiceStateUpdate', (oldState: VoiceState, newState: VoiceState) => {
      this.handleVoiceStateUpdate(oldState, newState);
    });

    this.heartbeat = setInterval(() => {
      this.sweepConnections();
    }, HEARTBEAT_INTERVAL_MS);

    this.connectionRefresh = setInterval(() => {
      void this.refreshConnections();
    }, CONNECTION_REFRESH_MS);
    this.connectionRefresh.unref?.();

    this.sessionCleanup = setInterval(() => {
      void this.sessions.pruneExpired().catch((error: unknown) => {
        debug(`session cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      });
    }, SESSION_CLEANUP_MS);
    this.sessionCleanup.unref?.();

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        reject(error);
      };

      this.httpServer.once('error', onError);
      this.httpServer.listen(this.options.port, this.options.host, () => {
        this.httpServer.off('error', onError);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }

    if (this.connectionRefresh) {
      clearInterval(this.connectionRefresh);
      this.connectionRefresh = undefined;
    }

    if (this.sessionCleanup) {
      clearInterval(this.sessionCleanup);
      this.sessionCleanup = undefined;
    }

    for (const {timer} of this.pending.values()) {
      clearTimeout(timer);
    }

    this.pending.clear();

    for (const socket of this.wss.clients) {
      socket.terminate();
    }

    this.connections.clear();

    await new Promise<void>(resolve => {
      this.wss.close(() => {
        this.httpServer.close(() => {
          resolve();
        });
      });
    });
  }

  get port(): number {
    const address = this.httpServer.address();
    return typeof address === 'object' && address !== null ? address.port : this.options.port;
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);

    if (!this.applyCors(request, response)) {
      this.sendJson(response, 403, {code: 'CORS_ORIGIN_FORBIDDEN'});
      return;
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {'cache-control': 'no-store'});
      response.end();
      return;
    }

    try {
      switch (url.pathname) {
        case '/health':
          this.sendJson(response, 200, {ok: true, protocolVersion: PROTOCOL_VERSION});
          return;
        case AUTH_LOGIN_PATH:
          this.handleLogin(url, response);
          return;
        case AUTH_CALLBACK_PATH:
          await this.handleCallback(url, response, 'web');
          return;
        case AUTH_CALLBACK_DESKTOP_PATH:
          await this.handleCallback(url, response, 'desktop');
          return;
        case AUTH_REFRESH_PATH:
          await this.handleRefresh(request, response);
          return;
        case AUTH_LOGOUT_PATH:
          await this.handleLogout(request, response);
          return;
        case AUTH_SESSION_PATH:
          await this.handleSessionInfo(request, response);
          return;
        case '/api/state':
          await this.handleStateSnapshot(request, response);
          return;
        default:
          this.sendJson(response, 404, {code: 'NOT_FOUND'});
      }
    } catch (error: unknown) {
      if (error instanceof OAuthError) {
        this.sendJson(response, error.status, {code: 'OAUTH_ERROR', message: error.message});
        return;
      }

      debug(`API request failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      this.sendJson(response, 500, {code: 'INTERNAL_ERROR'});
    }
  }

  /** Kicks off a login by redirecting to Discord's consent screen. */
  private handleLogin(url: URL, response: ServerResponse): void {
    if (!this.oauth.isConfigured) {
      this.sendJson(response, 503, {code: 'OAUTH_NOT_CONFIGURED'});
      return;
    }

    const mode = parseRedirectMode(url);
    const clientState = parseClientState(url);
    const silent = url.searchParams.get('silent') === '1';

    if (mode === 'web' && this.options.webRedirectUrl === '') {
      throw new OAuthError('web login is not configured (set APP_WEB_REDIRECT_URL)', 503);
    }

    const {url: authorizeUrl} = this.oauth.buildAuthorizeUrl(mode, clientState, silent);
    response.writeHead(302, {location: authorizeUrl, 'cache-control': 'no-store'});
    response.end();
  }

  /**
   * Discord's redirect back. Validates state, exchanges the code server-side, issues a
   * Muse session, and forwards the user on with it.
   *
   * The state check happens before anything else and consumes the state, so a replayed or
   * forged callback is rejected without an exchange ever being attempted.
   */
  private async handleCallback(url: URL, response: ServerResponse, mode: RedirectMode): Promise<void> {
    if (!this.oauth.isConfigured) {
      this.sendJson(response, 503, {code: 'OAUTH_NOT_CONFIGURED'});
      return;
    }

    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    if (!state) {
      throw new OAuthError('missing state');
    }

    const pending = this.oauth.states.consume(state);

    if (!pending) {
      // Covers unknown, already-used, and expired. Which one it was is not the caller's
      // business, and saying would confirm whether a given state ever existed.
      throw new OAuthError('invalid or expired state', 403);
    }

    if (pending.mode !== mode) {
      throw new OAuthError('state does not match this redirect', 403);
    }

    const callbackError = url.searchParams.get('error');

    if (callbackError || !code) {
      this.redirectToApp(response, pending, {
        error: this.normalizeCallbackError(callbackError),
        state: pending.clientState,
      });
      return;
    }

    try {
      const {user} = await this.oauth.exchange(code, pending.redirectUri);
      const session = await this.sessions.issue(user);

      this.redirectToApp(response, pending, {
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
        expires_at: String(session.expiresAt.getTime()),
        refresh_expires_at: String(session.refreshExpiresAt.getTime()),
        state: pending.clientState,
      });
    } catch {
      // Do not include the error: OAuth and persistence failures may carry authorization
      // codes, provider tokens, database contents, or request metadata.
      debug('OAuth callback failed after validating and consuming server state');
      this.redirectToApp(response, pending, {
        error: 'authentication_failed',
        state: pending.clientState,
      });
    }
  }

  /** Completes only the trusted second hop selected when the transaction was created. */
  private redirectToApp(response: ServerResponse, pending: PendingState, params: Record<string, string>): void {
    const target = pending.mode === 'desktop' ? this.options.desktopRedirectUrl : this.options.webRedirectUrl;

    if (target === '') {
      throw new OAuthError('no redirect target configured for this mode', 503);
    }

    const location = this.oauth.buildSuccessRedirect(target, pending.mode, params);
    response.writeHead(302, {location, 'cache-control': 'no-store'});
    response.end();
  }

  /** Never forwards arbitrary provider errors or descriptions to an app redirect. */
  private normalizeCallbackError(error: string | null): 'access_denied' | 'login_required' | 'authentication_failed' {
    if (error === 'access_denied' || error === 'login_required') {
      return error;
    }

    return 'authentication_failed';
  }

  private async handleRefresh(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      this.sendJson(response, 405, {code: 'METHOD_NOT_ALLOWED'});
      return;
    }

    const body = await this.readJsonBody(request);
    const refreshToken = typeof body?.refreshToken === 'string' ? body.refreshToken : null;

    if (!refreshToken) {
      this.sendJson(response, 400, {code: ErrorCode.BAD_REQUEST, message: 'refreshToken is required'});
      return;
    }

    const session = await this.sessions.refresh(refreshToken);

    if (!session) {
      this.sendJson(response, 401, {code: ErrorCode.UNAUTHORIZED});
      return;
    }

    this.sendJson(response, 200, {
      accessToken: session.accessToken,
      expiresAt: session.expiresAt.getTime(),
      refreshToken: session.refreshToken,
      refreshExpiresAt: session.refreshExpiresAt.getTime(),
      user: session.user,
    });
  }

  private async handleLogout(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      this.sendJson(response, 405, {code: 'METHOD_NOT_ALLOWED'});
      return;
    }

    const identity = await this.authenticateRequest(request);

    if (!identity) {
      this.sendJson(response, 401, {code: ErrorCode.UNAUTHORIZED});
      return;
    }

    await this.sessions.revoke(identity.sessionId);
    // Revocation has to reach sockets that are already open, or logging out would leave
    // a live connection happily accepting commands.
    this.closeConnectionsForSession(identity.sessionId);
    this.sendJson(response, 200, {ok: true});
  }

  private async handleSessionInfo(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const identity = await this.authenticateRequest(request);

    if (!identity) {
      this.sendJson(response, 401, {code: ErrorCode.UNAUTHORIZED});
      return;
    }

    const guilds = await this.handler.listGuildsFor(identity.user);

    this.sendJson(response, 200, {
      user: identity.user,
      expiresAt: identity.expiresAt.getTime(),
      guilds: guilds.map(guild => ({guildId: guild.id, guildName: guild.name})),
    });
  }

  /** State snapshot over HTTP, scoped to the caller exactly as the socket is. */
  private async handleStateSnapshot(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const identity = await this.authenticateRequest(request);

    if (!identity) {
      this.sendJson(response, 401, {code: ErrorCode.UNAUTHORIZED});
      return;
    }

    const states = await this.collectStatesFor(identity.user);

    this.sendJson(response, 200, {protocolVersion: PROTOCOL_VERSION, states});
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  /** Pulls a bearer token from the Authorization header. */
  private extractBearerToken(request: IncomingMessage): string | null {
    // AUTH_HEADER is 'authorization', which Node types as a single string rather than
    // the string | string[] it gives unrecognised headers.
    const header = request.headers.authorization;

    if (header?.startsWith(BEARER_PREFIX)) {
      return header.slice(BEARER_PREFIX.length).trim() || null;
    }

    return null;
  }

  private async authenticateRequest(request: IncomingMessage, websocketUrl?: URL) {
    // Query tokens exist solely for browser WebSocket clients, which cannot set an
    // Authorization header on an upgrade. Ordinary HTTP endpoints never accept them.
    const token = this.extractBearerToken(request)
      ?? websocketUrl?.searchParams.get(AUTH_QUERY_PARAM)
      ?? null;

    return token === null ? null : this.sessions.verify(token);
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  private async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');

    const reject = () => {
      // The socket is raw here, so the HTTP response has to be written by hand
      // before tearing it down.
      const body = JSON.stringify({code: ErrorCode.UNAUTHORIZED});
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\n'
        + 'Connection: close\r\n'
        + 'Content-Type: application/json\r\n'
        + `Content-Length: ${Buffer.byteLength(body)}\r\n`
        + 'Cache-Control: no-store\r\n'
        + `\r\n${body}`,
      );
      socket.destroy();
    };

    try {
      const identity = await this.authenticateRequest(request, url);

      if (!identity) {
        reject();
        return;
      }

      this.wss.handleUpgrade(request, socket, head, ws => {
        void this.acceptConnection(ws, identity.user, identity.sessionId, identity.expiresAt.getTime());
      });
    } catch (error: unknown) {
      debug(`API upgrade failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      reject();
    }
  }

  private async acceptConnection(
    socket: WebSocket,
    user: AuthenticatedUser,
    sessionId: string,
    expiresAt: number,
  ): Promise<void> {
    const connection: Connection = {
      socket,
      user,
      sessionId,
      expiresAt,
      visibleGuilds: new Map(),
      voice: null,
    };

    this.registerConnection(connection);

    try {
      await this.refreshConnection(connection);
    } catch (error: unknown) {
      debug(`failed to resolve guilds for ${user.userId}: ${error instanceof Error ? error.message : 'unknown'}`);
      this.send(socket, {
        type: 'error',
        code: ErrorCode.GUILD_UNAVAILABLE,
        message: 'could not resolve your guilds, try reconnecting',
      });
      socket.close();
      return;
    }

    connection.voice = findVoiceLocation(this.visibleGuildObjects(connection), user.userId);

    this.send(socket, {
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      botUserId: this.client.user?.id ?? '',
      user,
      guilds: this.guildSummaries(connection),
      voice: connection.voice,
      sessionExpiresAt: expiresAt,
    });

    this.sendVisibleStates(connection);
  }

  private registerConnection(connection: Connection): void {
    const {socket} = connection;

    this.connections.set(socket, connection);
    this.liveSockets.add(socket);

    socket.on('pong', () => {
      this.liveSockets.add(socket);
    });

    socket.on('error', error => {
      debug(`API websocket error: ${error.message}`);
    });

    socket.on('close', () => {
      this.connections.delete(socket);
    });

    socket.on('message', data => {
      void this.handleMessage(connection, decodeFrame(data));
    });
  }

  private async handleMessage(connection: Connection, raw: string): Promise<void> {
    const {socket} = connection;
    let message: ClientMessage;

    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(socket, {type: 'error', code: ErrorCode.BAD_REQUEST, message: 'malformed JSON'});
      return;
    }

    if (message?.type === 'ping') {
      this.send(socket, {type: 'pong', id: message.id});
      return;
    }

    if (message?.type !== 'command' || typeof message.id !== 'string' || typeof message.guildId !== 'string' || !message.command) {
      this.send(socket, {type: 'error', code: ErrorCode.BAD_REQUEST, message: 'unrecognised message'});
      return;
    }

    // Sessions are checked again here, not just at the handshake: a long-lived socket
    // must stop working the moment its session expires or is revoked.
    if (Date.now() >= connection.expiresAt) {
      this.send(socket, {type: 'error', id: message.id, code: ErrorCode.UNAUTHORIZED, message: 'session expired'});
      socket.close(CLOSE_SESSION_ENDED, 'session expired');
      return;
    }

    try {
      // Full re-authorization per command: membership and capabilities are resolved
      // from Discord here, not read from anything cached on the connection.
      await this.handler.execute(connection.user, message.guildId, message.command);

      this.send(socket, {type: 'ack', id: message.id});
    } catch (error: unknown) {
      this.send(socket, this.toErrorMessage(message.id, error));
    }
  }

  private toErrorMessage(id: string, error: unknown): ServerMessage {
    if (error instanceof VoiceChannelRequiredError) {
      return {
        type: 'error',
        id,
        code: ErrorCode.VOICE_CHANNEL_REQUIRED,
        message: error.message,
        data: {voiceChannels: error.voiceChannels},
      };
    }

    if (error instanceof GuildUnavailableError) {
      return {
        type: 'error',
        id,
        code: ErrorCode.GUILD_UNAVAILABLE,
        message: error.message,
      };
    }

    if (error instanceof ForbiddenError) {
      return {
        type: 'error',
        id,
        code: ErrorCode.FORBIDDEN,
        message: error.message,
        data: {requiredCapability: error.capability},
      };
    }

    if (error instanceof UnknownTrackError) {
      return {
        type: 'error',
        id,
        code: ErrorCode.UNKNOWN_TRACK,
        message: error.message,
        data: {unknownTrackIds: error.trackIds},
      };
    }

    return {
      type: 'error',
      id,
      code: ErrorCode.COMMAND_FAILED,
      // The player's own wording, so the app can show what Discord would have shown.
      message: error instanceof Error ? error.message : 'command failed',
    };
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  private sweepConnections(): void {
    const now = Date.now();

    for (const socket of this.wss.clients) {
      const connection = this.connections.get(socket);

      if (connection && now >= connection.expiresAt) {
        socket.close(CLOSE_SESSION_ENDED, 'session expired');
        continue;
      }

      if (!this.liveSockets.has(socket)) {
        socket.terminate();
        continue;
      }

      this.liveSockets.delete(socket);
      socket.ping();
    }
  }

  private async refreshConnections(): Promise<void> {
    await Promise.all([...this.connections.values()].map(async connection => {
      if (connection.socket.readyState !== WebSocket.OPEN) {
        return;
      }

      const beforeScope = this.scopeSignature(connection);
      const beforeCapabilities = this.capabilitiesSignature(connection);

      try {
        // A revoked session must not survive on an already-open socket until it expires.
        if (!await this.sessions.isActive(connection.sessionId)) {
          connection.socket.close(CLOSE_SESSION_ENDED, 'session revoked');
          return;
        }

        await this.refreshConnection(connection);
      } catch (error: unknown) {
        debug(`connection refresh failed: ${error instanceof Error ? error.message : 'unknown'}`);
        return;
      }

      const scopeChanged = this.scopeSignature(connection) !== beforeScope;
      const capabilitiesChanged = this.capabilitiesSignature(connection) !== beforeCapabilities;

      if (scopeChanged) {
        // This is a complete replacement list. It lets the client discard snapshots for
        // a guild the user has left instead of retaining now-unauthorized stale data.
        this.send(connection.socket, {type: 'scope', guilds: this.guildSummaries(connection)});
      }

      if (scopeChanged || capabilitiesChanged) {
        this.sendVisibleStates(connection);
      }

      const voice = findVoiceLocation(this.visibleGuildObjects(connection), connection.user.userId);

      if (!this.sameLocation(connection.voice, voice)) {
        connection.voice = voice;
        this.send(connection.socket, {type: 'voiceState', voice});
      }
    }));
  }

  /** Re-resolves which guilds this connection can see, and the caller's capabilities in each. */
  private async refreshConnection(connection: Connection): Promise<void> {
    const guilds = await this.handler.listGuildsFor(connection.user);
    const callers = await Promise.all(guilds.map(async guild =>
      this.handler.authorizeGuild(connection.user, guild.id).catch(() => null)));
    const visible = new Map<string, GuildCapabilities>();

    for (const [index, guild] of guilds.entries()) {
      const caller = callers[index];

      if (caller) {
        visible.set(guild.id, caller.capabilities);
      }
    }

    connection.visibleGuilds = visible;
  }

  private closeConnectionsForSession(sessionId: string): void {
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId) {
        connection.socket.close(CLOSE_SESSION_ENDED, 'session revoked');
      }
    }
  }

  private guildSummaries(connection: Connection) {
    return [...connection.visibleGuilds.keys()].map(guildId => ({
      guildId,
      guildName: this.client.guilds.cache.get(guildId)?.name ?? '',
    }));
  }

  private scopeSignature(connection: Connection): string {
    return JSON.stringify(this.guildSummaries(connection));
  }

  private capabilitiesSignature(connection: Connection): string {
    return JSON.stringify([...connection.visibleGuilds.entries()]);
  }

  // -------------------------------------------------------------------------
  // Voice-state routing
  // -------------------------------------------------------------------------

  /**
   * Pushes the authenticated user's own voice location when it changes.
   *
   * Only the connection belonging to the user who moved is notified, and only about
   * themselves — other members' movements are nobody else's business, and this is not a
   * presence feed.
   */
  private handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    const userId = newState.id || oldState.id;

    if (!userId) {
      return;
    }

    for (const connection of this.connections.values()) {
      if (connection.user.userId !== userId) {
        continue;
      }

      const voice = findVoiceLocation(this.visibleGuildObjects(connection), userId);

      if (this.sameLocation(connection.voice, voice)) {
        continue;
      }

      connection.voice = voice;
      this.send(connection.socket, {type: 'voiceState', voice});
    }
  }

  private sameLocation(a: VoiceLocation | null, b: VoiceLocation | null): boolean {
    if (a === null || b === null) {
      return a === b;
    }

    return a.guildId === b.guildId && a.voiceChannelId === b.voiceChannelId;
  }

  private * visibleGuildObjects(connection: Connection): Generator<Guild> {
    for (const guildId of connection.visibleGuilds.keys()) {
      const guild = this.client.guilds.cache.get(guildId);

      if (guild) {
        yield guild;
      }
    }
  }

  // -------------------------------------------------------------------------
  // State broadcasting
  // -------------------------------------------------------------------------

  private subscribeToPlayer(player: Player): void {
    const onChange = () => {
      this.scheduleBroadcast(player.guildId, 'normal');
    };

    player.on('statusChange', onChange);
    player.on('trackChange', onChange);
    player.on('queueChange', onChange);
    player.on('seek', onChange);
    player.on('volumeChange', onChange);
    player.on('loopChange', onChange);
    player.on('connectionChange', onChange);
    player.on('duckingChange', () => {
      this.scheduleBroadcast(player.guildId, 'ducking');
    });
  }

  private scheduleBroadcast(guildId: string, kind: PendingKind): void {
    const existing = this.pending.get(guildId);

    if (existing) {
      // A real state change should not wait behind a ducking debounce.
      if (kind === 'normal' && existing.kind === 'ducking') {
        clearTimeout(existing.timer);
      } else {
        return;
      }
    }

    const timer = setTimeout(() => {
      this.pending.delete(guildId);
      this.broadcastGuild(guildId);
    }, kind === 'ducking' ? DUCKING_DEBOUNCE_MS : COALESCE_MS);

    // Never hold the process open for a pending UI update.
    timer.unref?.();

    this.pending.set(guildId, {timer, kind});
  }

  /**
   * Sends one guild's state to every connection entitled to see it.
   *
   * Serialized per connection rather than once, because the snapshot embeds the
   * recipient's own capabilities. A connection with no entry for this guild is skipped
   * entirely — that filter is what keeps one guild's queue from reaching a user who is
   * not in it.
   */
  private broadcastGuild(guildId: string): void {
    if (this.connections.size === 0) {
      return;
    }

    const guild = this.client.guilds.cache.get(guildId);

    if (!guild) {
      return;
    }

    for (const connection of this.connections.values()) {
      const capabilities = connection.visibleGuilds.get(guildId);

      if (!capabilities) {
        continue;
      }

      this.send(connection.socket, {type: 'state', state: this.serializeFor(guild, capabilities)});
    }
  }

  private sendVisibleStates(connection: Connection): void {
    for (const [guildId, capabilities] of connection.visibleGuilds) {
      const guild = this.client.guilds.cache.get(guildId);

      if (guild) {
        this.send(connection.socket, {type: 'state', state: this.serializeFor(guild, capabilities)});
      }
    }
  }

  private async collectStatesFor(user: AuthenticatedUser): Promise<GuildState[]> {
    const guilds = await this.handler.listGuildsFor(user);
    const callers = await Promise.all(guilds.map(async guild =>
      this.handler.authorizeGuild(user, guild.id).catch(() => null)));

    return guilds.flatMap((guild, index) => {
      const caller = callers[index];

      return caller ? [this.serializeFor(guild, caller.capabilities)] : [];
    });
  }

  private serializeFor(guild: Guild, capabilities: GuildCapabilities): GuildState {
    return serializeGuildState(this.playerManager.get(guild.id), guild, capabilities);
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  private send(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'});
    response.end(JSON.stringify(body));
  }

  /** Allows the configured web app origin only. Desktop/native and CLI calls omit Origin. */
  private applyCors(request: IncomingMessage, response: ServerResponse): boolean {
    const {origin} = request.headers;

    if (!origin) {
      return true;
    }

    if (this.webOrigin === null || origin !== this.webOrigin) {
      return false;
    }

    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('vary', 'Origin');
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    response.setHeader('access-control-allow-headers', 'Authorization, Content-Type');

    return true;
  }

  private async readJsonBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of request) {
      size += (chunk as Buffer).length;

      // These endpoints take one short token; anything larger is not a real client.
      if (size > 8_192) {
        throw new OAuthError('request body too large', 413);
      }

      chunks.push(chunk as Buffer);
    }

    if (chunks.length === 0) {
      return null;
    }

    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}
