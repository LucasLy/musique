import {createHash, randomBytes, timingSafeEqual} from 'crypto';
import {AppSession} from '@prisma/client';
import {prisma} from '../../utils/db.js';
import {AuthenticatedUser} from '../protocol.js';

/**
 * Session tokens issued to app clients.
 *
 * These are **our** tokens, not Discord's. The Discord access token obtained during the
 * OAuth2 exchange is read once (to fetch the user's profile and guild list) and then
 * discarded — it is never persisted and never sent to a client, so neither a database
 * leak nor a compromised client yields anything replayable against Discord.
 *
 * ## Token shape
 *
 * `<sessionId>.<secret>`, where both halves are URL-safe base64 of 16 and 32 random
 * bytes. The ID half makes verification an indexed point read instead of a scan; the
 * secret half is what is actually checked, against a stored SHA-256 and with a
 * constant-time comparison.
 *
 * Only the hash is stored. The plaintext exists exactly once, in the response that
 * issues it, and cannot be recovered from the database afterwards.
 */

/** Bytes of entropy in the secret half of a token. */
const SECRET_BYTES = 32;
const ID_BYTES = 16;

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  refreshExpiresAt: Date;
  user: AuthenticatedUser;
}

export interface SessionIdentity {
  sessionId: string;
  user: AuthenticatedUser;
  expiresAt: Date;
}

export interface SessionStoreOptions {
  /** How long an access token lives. */
  ttlSeconds: number;
  /** How long a refresh token lives. Re-login is required past this. */
  refreshTtlSeconds: number;
}

const base64url = (bytes: Buffer) => bytes.toString('base64url');

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Compares two hex digests without leaking how far the match got. */
const digestsMatch = (a: string, b: string) => {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');

  return left.length === right.length && timingSafeEqual(left, right);
};

const splitToken = (token: string): {id: string; presented: string} | null => {
  const separator = token.indexOf('.');

  if (separator <= 0 || separator === token.length - 1) {
    return null;
  }

  return {id: token.slice(0, separator), presented: token};
};

const toUser = (session: AppSession): AuthenticatedUser => ({
  userId: session.discordUserId,
  displayName: session.displayName,
  avatarUrl: session.avatarUrl,
});

export default class SessionStore {
  constructor(private readonly options: SessionStoreOptions) {}

  /**
   * Creates a session for a freshly authenticated Discord user.
   *
   * Stores only what the app needs to render "you are logged in as": ID, display name,
   * avatar. Notably absent: email, which is why the `email` scope is not requested.
   */
  async issue(user: AuthenticatedUser): Promise<IssuedSession> {
    const id = base64url(randomBytes(ID_BYTES));
    const accessToken = `${id}.${base64url(randomBytes(SECRET_BYTES))}`;
    const refreshToken = `${id}.${base64url(randomBytes(SECRET_BYTES))}`;
    const now = Date.now();
    const expiresAt = new Date(now + (this.options.ttlSeconds * 1000));
    const refreshExpiresAt = new Date(now + (this.options.refreshTtlSeconds * 1000));

    await prisma.appSession.create({
      data: {
        id,
        discordUserId: user.userId,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        tokenHash: hashToken(accessToken),
        refreshTokenHash: hashToken(refreshToken),
        expiresAt,
        refreshExpiresAt,
      },
    });

    return {accessToken, refreshToken, expiresAt, refreshExpiresAt, user};
  }

  /**
   * Resolves a bearer token to an identity.
   *
   * @returns null for anything not currently usable — unknown, malformed, expired, or
   * revoked. The caller gets one undifferentiated 401; which of those it was is not the
   * client's business and distinguishing them leaks whether a token ever existed.
   */
  async verify(token: string, now: Date = new Date()): Promise<SessionIdentity | null> {
    const parts = splitToken(token);

    if (!parts) {
      return null;
    }

    const session = await prisma.appSession.findUnique({where: {id: parts.id}});

    if (!session || !digestsMatch(session.tokenHash, hashToken(parts.presented))) {
      return null;
    }

    if (session.revokedAt !== null || session.expiresAt <= now) {
      return null;
    }

    return {sessionId: session.id, user: toUser(session), expiresAt: session.expiresAt};
  }

  /**
   * Exchanges a refresh token for a new pair, rotating both.
   *
   * The old access token stops working immediately, so a stolen refresh token cannot be
   * used alongside the legitimate client's session indefinitely — whichever side refreshes
   * second is locked out and the user notices.
   */
  async refresh(refreshToken: string, now: Date = new Date()): Promise<IssuedSession | null> {
    const parts = splitToken(refreshToken);

    if (!parts) {
      return null;
    }

    const session = await prisma.appSession.findUnique({where: {id: parts.id}});

    if (!session || !digestsMatch(session.refreshTokenHash, hashToken(parts.presented))) {
      return null;
    }

    if (session.revokedAt !== null || session.refreshExpiresAt <= now) {
      return null;
    }

    const nextAccessToken = `${session.id}.${base64url(randomBytes(SECRET_BYTES))}`;
    const nextRefreshToken = `${session.id}.${base64url(randomBytes(SECRET_BYTES))}`;
    const expiresAt = new Date(now.getTime() + (this.options.ttlSeconds * 1000));
    // The refresh window slides, but never past the original absolute deadline — otherwise
    // a session that keeps refreshing would never require a fresh Discord consent.
    const refreshExpiresAt = new Date(Math.min(
      now.getTime() + (this.options.refreshTtlSeconds * 1000),
      session.refreshExpiresAt.getTime(),
    ));

    // The current refresh hash is part of the update predicate. Two concurrent requests
    // can both read the old row, but only one can rotate it; the loser observes count=0
    // and gets a 401 instead of receiving a token pair that was already invalidated.
    const {count} = await prisma.appSession.updateMany({
      where: {
        id: session.id,
        refreshTokenHash: session.refreshTokenHash,
        revokedAt: null,
        refreshExpiresAt: {gt: now},
      },
      data: {
        tokenHash: hashToken(nextAccessToken),
        refreshTokenHash: hashToken(nextRefreshToken),
        expiresAt,
        refreshExpiresAt,
      },
    });

    if (count !== 1) {
      return null;
    }

    return {
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      expiresAt,
      refreshExpiresAt,
      user: toUser(session),
    };
  }

  /**
   * Whether a session is still usable, by ID alone.
   *
   * For revalidating sockets that are already open — the token itself is long gone by
   * then, and re-checking is what makes a revocation take effect on a live connection
   * rather than whenever it happens to reconnect.
   */
  async isActive(sessionId: string, now: Date = new Date()): Promise<boolean> {
    const session = await prisma.appSession.findUnique({
      where: {id: sessionId},
      select: {revokedAt: true, expiresAt: true},
    });

    return session !== null && session.revokedAt === null && session.expiresAt > now;
  }

  /** Revokes one session. Idempotent, and safe to call for an ID that no longer exists. */
  async revoke(sessionId: string): Promise<void> {
    await prisma.appSession.updateMany({
      where: {id: sessionId, revokedAt: null},
      data: {revokedAt: new Date()},
    });
  }

  /** Revokes every session belonging to a user. For "sign out everywhere". */
  async revokeAllForUser(discordUserId: string): Promise<number> {
    const {count} = await prisma.appSession.updateMany({
      where: {discordUserId, revokedAt: null},
      data: {revokedAt: new Date()},
    });

    return count;
  }

  /**
   * Deletes sessions whose refresh window has closed — past that they can never be
   * revived, so keeping the rows only grows the table.
   */
  async pruneExpired(now: Date = new Date()): Promise<number> {
    const {count} = await prisma.appSession.deleteMany({
      where: {refreshExpiresAt: {lte: now}},
    });

    return count;
  }
}
