import {Client, DiscordAPIError, Guild, GuildMember} from 'discord.js';

/**
 * Resolves a user's membership and roles in a guild, from the bot's own view of Discord.
 *
 * ## Why this is not just a cache read
 *
 * Muse does not enable the `GuildMembers` privileged intent, so `guild.members.cache` is
 * **not** a member list. discord.js only fills it opportunistically — from voice state
 * updates, from interactions, and with the bot itself. A perfectly ordinary member who is
 * not currently in a voice channel and has not run a slash command since the last restart
 * simply will not be there, and treating a cache miss as "not a member" would lock real
 * users out of their own guilds.
 *
 * So: cache first, and on a miss fall back to `guild.members.fetch(userId)`, which hits
 * `GET /guilds/{guild.id}/members/{user.id}`. That single-member route is *not* gated
 * behind the privileged intent — only the bulk list endpoint and the gateway member
 * events are — so this needs neither `GuildMembers` nor the `guilds.members.read` OAuth
 * scope. A successful fetch also populates the cache, so the fallback is self-limiting.
 *
 * ## Why it is memoized
 *
 * Every command authorizes, and the database runs on a single SQLite connection, so this
 * sits directly on the hot path. Results are cached briefly, negatively as well as
 * positively, which also stops a client spraying commands at a guild it is not in from
 * turning into a stream of REST calls against Discord.
 *
 * The TTL is the window in which a role change is not yet reflected. Kept short for that
 * reason, and {@link invalidate} exists so gateway events can cut it to zero.
 */

/** How long a resolution is reused. Short: this is the staleness window on a role change. */
export const MEMBER_CACHE_TTL_MS = 60_000;

/** Negative results expire faster — a user who just joined should not wait a full TTL. */
export const MEMBER_MISS_TTL_MS = 15_000;

/** Cap on memoized entries, evicted oldest-first. Bounds memory across many guilds. */
const MAX_ENTRIES = 5_000;

export interface ResolvedMember {
  member: GuildMember;
  /** Every role ID the member holds, including `@everyone` (which shares the guild's ID). */
  roleIds: Set<string>;
  /** True when the member has Discord's Manage Server permission, or owns the guild. */
  isGuildManager: boolean;
}

interface CacheEntry {
  value: ResolvedMember | null;
  expiresAt: number;
}

/** Discord's code for "this user is not in this guild", as opposed to a transport failure. */
const UNKNOWN_MEMBER = 10007;

export default class MemberResolver {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly client: Client) {}

  /**
   * Resolves a member, or null when the user is genuinely not in the guild.
   *
   * A transport failure is *not* reported as "not a member": it throws, so a Discord
   * outage surfaces as an error rather than silently revoking everyone's access.
   */
  async resolve(guildId: string, userId: string, now: number = Date.now()): Promise<ResolvedMember | null> {
    const key = `${guildId}:${userId}`;
    const cached = this.cache.get(key);

    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const guild = this.client.guilds.cache.get(guildId);

    if (!guild) {
      // The bot is not in this guild at all. Nothing to resolve, and nothing worth
      // caching — guild availability is already tracked by discord.js.
      return null;
    }

    // A previously memoized entry has reached its staleness bound. Bypass discord.js's
    // member cache this time so a removal or role loss that was not delivered through
    // the privileged GuildMembers gateway intent cannot remain trusted indefinitely.
    const resolved = await this.lookup(guild, userId, cached !== undefined);
    this.remember(key, resolved, now);

    return resolved;
  }

  /**
   * Drops a memoized entry so the next resolve goes back to Discord. Called from the
   * gateway when a member's roles change or they leave.
   */
  invalidate(guildId: string, userId: string): void {
    this.cache.delete(`${guildId}:${userId}`);
  }

  /** Drops every memoized entry for a guild — for a role deletion or a permission change. */
  invalidateGuild(guildId: string): void {
    const prefix = `${guildId}:`;

    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  /** Drops everything. Exposed for tests. */
  clear(): void {
    this.cache.clear();
  }

  private async lookup(guild: Guild, userId: string, forceRefresh: boolean): Promise<ResolvedMember | null> {
    const cachedMember = guild.members.cache.get(userId);

    if (cachedMember && !forceRefresh) {
      return this.describe(cachedMember);
    }

    try {
      // Ordinary cache misses use force:false so discord.js can reuse an in-flight
      // request. Once our memo expires, force:true bounds how long a stale discord.js
      // cache entry can preserve removed membership or roles.
      const member = await guild.members.fetch({user: userId, force: forceRefresh});
      return this.describe(member);
    } catch (error: unknown) {
      if (error instanceof DiscordAPIError && error.code === UNKNOWN_MEMBER) {
        guild.members.cache.delete(userId);
        return null;
      }

      throw error;
    }
  }

  private describe(member: GuildMember): ResolvedMember {
    return {
      member,
      roleIds: new Set(member.roles.cache.keys()),
      // Guild ownership and the administrator flag are folded into this by discord.js,
      // so the owner of a guild with no explicit role grants is still a manager.
      isGuildManager: member.permissions.has('ManageGuild'),
    };
  }

  private remember(key: string, value: ResolvedMember | null, now: number): void {
    if (this.cache.size >= MAX_ENTRIES) {
      // Map preserves insertion order, so the first key is the oldest write.
      const oldest = this.cache.keys().next();

      if (!oldest.done) {
        this.cache.delete(oldest.value);
      }
    }

    this.cache.set(key, {
      value,
      expiresAt: now + (value === null ? MEMBER_MISS_TTL_MS : MEMBER_CACHE_TTL_MS),
    });
  }
}
