import {prisma} from '../../utils/db.js';
import {Capability, CAPABILITIES, ClientCommand, GuildCapabilities} from '../protocol.js';
import {ResolvedMember} from './member-resolver.js';

/**
 * The permission model: which Discord roles may do what, per guild.
 *
 * ## Defaults, and why there are no rows for a fresh guild
 *
 * A guild the owner has never configured must work immediately, so the defaults live in
 * code and the table holds only *additions* to them:
 *
 *   - Everyone who is a member of the guild may {@link DEFAULT_CAPABILITIES add to the
 *     queue and remove their own entries}, and may always skip a track they added.
 *   - Anyone with Discord's Manage Server permission may do everything.
 *
 * That is the whole default. It is deliberately tight: a stranger who can reach the API
 * can queue music, but cannot clear someone else's queue or disconnect the bot.
 *
 * ## Grants are additive only
 *
 * A row grants one capability to one role. A member's effective set is the union of the
 * defaults and every row matching a role they hold. There is no deny row, so precedence
 * between conflicting rules never arises, and adding a role to someone can never take
 * permissions away — which is the behaviour people expect from Discord itself.
 *
 * ## Caching
 *
 * Guild grants are read once and memoized, because every command authorizes and SQLite
 * runs on a single connection. {@link invalidateGuild} exists for when a settings UI
 * eventually starts writing to this table.
 */

/** Capabilities every guild member holds, with or without any configuration. */
export const DEFAULT_CAPABILITIES: readonly Capability[] = ['add', 'removeOwn'] as const;

/** How long a guild's grant rows are reused before being re-read. */
export const GRANTS_CACHE_TTL_MS = 300_000;

/** Which capability a command needs. See the table in `protocol.ts`. */
export const CAPABILITY_FOR_ACTION: Record<ClientCommand['action'], Capability> = {
  play: 'pause',
  pause: 'pause',
  skip: 'skip',
  back: 'skip',
  seek: 'seek',
  seekForward: 'seek',
  replay: 'seek',
  add: 'add',
  clear: 'clear',
  remove: 'removeOthers',
  move: 'manageQueue',
  shuffle: 'manageQueue',
  setVolume: 'volume',
  setLoop: 'manageQueue',
  disconnect: 'connection',
  stop: 'clear',
};

const isCapability = (value: string): value is Capability => (CAPABILITIES as readonly string[]).includes(value);

interface GrantsCacheEntry {
  /** Maps a role ID to the capabilities granted to it. */
  byRole: Map<string, Set<Capability>>;
  expiresAt: number;
}

export default class CapabilityResolver {
  private readonly grants = new Map<string, GrantsCacheEntry>();

  /**
   * The caller's effective capabilities in one guild.
   *
   * Takes an already-resolved member rather than a user ID: resolving membership is the
   * caller's job, and doing it here would make it possible to ask about a user whose
   * membership was never checked.
   */
  async forMember(guildId: string, member: ResolvedMember, now: number = Date.now()): Promise<GuildCapabilities> {
    if (member.isGuildManager) {
      return {granted: [...CAPABILITIES], isGuildManager: true};
    }

    const byRole = await this.grantsFor(guildId, now);
    const granted = new Set<Capability>(DEFAULT_CAPABILITIES);

    for (const roleId of member.roleIds) {
      for (const capability of byRole.get(roleId) ?? []) {
        granted.add(capability);
      }
    }

    // Emitted in CAPABILITIES order so the payload is stable between calls and a client
    // can compare snapshots without sorting.
    return {
      granted: CAPABILITIES.filter(capability => granted.has(capability)),
      isGuildManager: false,
    };
  }

  /** Forces the next read for this guild to hit the database. */
  invalidateGuild(guildId: string): void {
    this.grants.delete(guildId);
  }

  /** Drops every memoized grant. Exposed for tests. */
  clear(): void {
    this.grants.clear();
  }

  private async grantsFor(guildId: string, now: number): Promise<Map<string, Set<Capability>>> {
    const cached = this.grants.get(guildId);

    if (cached && cached.expiresAt > now) {
      return cached.byRole;
    }

    const rows = await prisma.guildRoleCapability.findMany({
      where: {guildId},
      select: {roleId: true, capability: true},
    });

    const byRole = new Map<string, Set<Capability>>();

    for (const row of rows) {
      // A row whose capability this build does not recognise is skipped rather than
      // throwing: a downgrade must not lock everyone out of a guild.
      if (!isCapability(row.capability)) {
        continue;
      }

      const existing = byRole.get(row.roleId);

      if (existing) {
        existing.add(row.capability);
      } else {
        byRole.set(row.roleId, new Set([row.capability]));
      }
    }

    this.grants.set(guildId, {byRole, expiresAt: now + GRANTS_CACHE_TTL_MS});

    return byRole;
  }
}
