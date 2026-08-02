import {createHash, randomBytes, timingSafeEqual} from 'crypto';
import {URL, URLSearchParams} from 'url';
import {AuthenticatedUser, OAUTH_SCOPES} from '../protocol.js';

/**
 * Discord OAuth2 authorization code flow, entirely server-side.
 *
 * The client secret never leaves this process: the browser only ever sees a redirect to
 * Discord and, at the end, a Muse session token. The Discord access token obtained here
 * is used for exactly two calls (`/users/@me` and `/users/@me/guilds`) and then dropped.
 *
 * Scopes are `identify` and `guilds` only. `guilds.members.read` is deliberately **not**
 * requested: the bot already sees the caller's roles through its own gateway connection,
 * which is both more trustworthy (it cannot be influenced by the client) and one fewer
 * permission to justify on the consent screen.
 */

const DISCORD_API = 'https://discord.com/api/v10';
const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';

/**
 * How long an in-flight login may take. Long enough to log into Discord and click
 * approve, short enough that a leaked authorize URL is nearly always already dead.
 */
export const STATE_TTL_MS = 10 * 60 * 1000;

/** Cap on concurrent pending logins, so a flood of /auth/login cannot grow the map without bound. */
const MAX_PENDING_STATES = 512;

/** Which redirect style a login was started with. Decides where the user lands at the end. */
export type RedirectMode = 'web' | 'desktop';

export interface PendingState {
  mode: RedirectMode;
  redirectUri: string;
  /** Client-generated CSRF state returned only on the second hop back to the app. */
  clientState: string;
  /** Whether Discord was asked to skip consent for this transaction. */
  silent: boolean;
  createdAt: number;
}

type ClientHandoff = Pick<PendingState, 'clientState' | 'silent'>;

export interface DiscordProfile {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
}

export interface DiscordGuildSummary {
  id: string;
  name: string;
}

export interface OAuthOptions {
  clientId: string;
  clientSecret: string;
  /** Origin the API is reachable at, with no trailing slash. */
  publicUrl: string;
}

/** Injectable for tests; matches the shape of global fetch. */
export type FetchLike = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}) => Promise<{ok: boolean; status: number; text: () => Promise<string>}>;

export class OAuthError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'OAuthError';
  }
}

const constantTimeEquals = (a: string, b: string) => {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();

  return timingSafeEqual(left, right);
};

/**
 * The `state` parameter: a single-use, short-lived, unguessable value tying a callback
 * back to a login this server actually started.
 *
 * This is the CSRF defence. Without it, an attacker can send a victim to our callback
 * with the attacker's own authorization code and silently log the victim into the
 * attacker's account. Consumption is destructive and happens before anything else, so a
 * replayed callback fails even if the code is still valid.
 *
 * Held in memory rather than the database on purpose: a restart invalidating logins that
 * are seconds old is a non-event, and this sits in front of an unauthenticated endpoint
 * where a per-request write would be the cheapest possible denial-of-service.
 */
export class StateStore {
  private readonly states = new Map<string, PendingState>();

  create(
    mode: RedirectMode,
    redirectUri: string,
    handoff: ClientHandoff,
    now: number = Date.now(),
  ): string {
    this.prune(now);

    if (this.states.size >= MAX_PENDING_STATES) {
      throw new OAuthError('too many logins in progress, try again shortly', 429);
    }

    const state = randomBytes(32).toString('base64url');
    this.states.set(state, {mode, redirectUri, ...handoff, createdAt: now});

    return state;
  }

  /**
   * Validates and destroys a state in one step.
   *
   * @returns the pending login, or null when the state is unknown, already used, or expired.
   */
  consume(state: string, now: number = Date.now()): PendingState | null {
    this.prune(now);

    // Compare against stored keys in constant time. A Map lookup is not constant-time,
    // but the value is 256 bits of entropy with a 10-minute life, so the exposure is
    // theoretical; doing it properly costs nothing at this table size.
    let matched: string | undefined;

    for (const candidate of this.states.keys()) {
      if (candidate.length === state.length && constantTimeEquals(candidate, state)) {
        matched = candidate;
        break;
      }
    }

    if (matched === undefined) {
      return null;
    }

    const pending = this.states.get(matched)!;
    this.states.delete(matched);

    if (now - pending.createdAt > STATE_TTL_MS) {
      return null;
    }

    return pending;
  }

  /**
   * Pending logins currently held, including any that have aged out but not yet been
   * pruned — pruning happens on create and consume, not on read. Exposed for tests.
   */
  get size(): number {
    return this.states.size;
  }

  private prune(now: number = Date.now()): void {
    for (const [state, pending] of this.states) {
      if (now - pending.createdAt > STATE_TTL_MS) {
        this.states.delete(state);
      }
    }
  }
}

export default class DiscordOAuth {
  readonly states = new StateStore();

  constructor(
    private readonly options: OAuthOptions,
    private readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) {}

  /** False when the app credentials are missing, in which case login endpoints 503. */
  get isConfigured(): boolean {
    return this.options.clientId !== '' && this.options.clientSecret !== '';
  }

  /**
   * The `redirect_uri` for a mode. Must match a URI registered in the Discord developer
   * portal byte for byte, and must be identical in the authorize and token requests —
   * Discord rejects the exchange otherwise.
   */
  redirectUri(mode: RedirectMode): string {
    return mode === 'desktop'
      ? `${this.options.publicUrl}/auth/callback/desktop`
      : `${this.options.publicUrl}/auth/callback`;
  }

  /** Discord's authorization URL, with a freshly minted server state. */
  buildAuthorizeUrl(mode: RedirectMode, clientState: string, silent: boolean): {url: string; state: string} {
    const redirectUri = this.redirectUri(mode);
    const state = this.states.create(mode, redirectUri, {clientState, silent});

    const query = new URLSearchParams({
      client_id: this.options.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: OAUTH_SCOPES.join(' '),
      state,
      prompt: silent ? 'none' : 'consent',
    });

    return {url: `${DISCORD_AUTHORIZE_URL}?${query.toString()}`, state};
  }

  /**
   * Trades an authorization code for a Discord access token, then immediately reads the
   * profile and guild list with it.
   *
   * The access token is deliberately not returned: everything downstream needs is
   * extracted here, so there is no opportunity for it to be stored or leaked.
   */
  async exchange(code: string, redirectUri: string): Promise<{
    user: AuthenticatedUser;
    guildIds: Set<string>;
  }> {
    const accessToken = await this.requestAccessToken(code, redirectUri);
    const [profile, guilds] = await Promise.all([
      this.fetchJson<DiscordProfile>(`${DISCORD_API}/users/@me`, accessToken),
      this.fetchJson<DiscordGuildSummary[]>(`${DISCORD_API}/users/@me/guilds`, accessToken),
    ]);

    return {
      user: {
        userId: profile.id,
        displayName: profile.global_name ?? profile.username,
        avatarUrl: profile.avatar
          ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.png`
          : null,
      },
      guildIds: new Set(guilds.map(guild => guild.id)),
    };
  }

  /**
   * Where to send the user once a session exists.
   *
   * Web redirects carry the token in the URL **fragment**, which browsers do not send to
   * servers and which stays out of access logs and `Referer` headers. Desktop redirects
   * use the query string, since a loopback listener or a custom scheme handler cannot
   * read a fragment.
   */
  buildSuccessRedirect(target: string, mode: RedirectMode, params: Record<string, string>): string {
    const query = new URLSearchParams(params).toString();

    if (mode === 'desktop') {
      const separator = target.includes('?') ? '&' : '?';
      return `${target}${separator}${query}`;
    }

    return `${target}#${query}`;
  }

  private async requestAccessToken(code: string, redirectUri: string): Promise<string> {
    const response = await this.fetchImpl(`${DISCORD_API}/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        // Client secret goes in the Authorization header rather than the body: Discord
        // accepts either, and this keeps it out of anything that logs request bodies.
        authorization: `Basic ${Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }).toString(),
    });

    if (!response.ok) {
      // Discord's error body can echo the request back; never surface it to the client.
      throw new OAuthError('Discord rejected the authorization code', 401);
    }

    const body = JSON.parse(await response.text()) as {access_token?: string};

    if (!body.access_token) {
      throw new OAuthError('Discord returned no access token', 502);
    }

    return body.access_token;
  }

  private async fetchJson<T>(url: string, accessToken: string): Promise<T> {
    const response = await this.fetchImpl(url, {
      headers: {authorization: `Bearer ${accessToken}`},
    });

    if (!response.ok) {
      throw new OAuthError(`Discord API call failed with ${response.status}`, 502);
    }

    return JSON.parse(await response.text()) as T;
  }
}

/** Parses `?mode=`, defaulting to web. Anything unrecognised is rejected rather than guessed. */
export const parseRedirectMode = (url: URL): RedirectMode => {
  const mode = url.searchParams.get('mode');

  if (mode === null || mode === 'web') {
    return 'web';
  }

  if (mode === 'desktop') {
    return 'desktop';
  }

  throw new OAuthError('mode must be "web" or "desktop"');
};

/** Exactly 32 client-generated random bytes encoded as lowercase hexadecimal. */
const CLIENT_STATE_PATTERN = /^[a-f0-9]{64}$/u;

/** Reads and validates the separate state the app expects on the final redirect. */
export const parseClientState = (url: URL): string => {
  const clientState = url.searchParams.get('client_state');

  if (!clientState || !CLIENT_STATE_PATTERN.test(clientState)) {
    throw new OAuthError('client_state must be 64 lowercase hexadecimal characters');
  }

  return clientState;
};
