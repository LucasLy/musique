import {Collection, DiscordAPIError} from 'discord.js';
import {vi} from 'vitest';

/**
 * A discord.js client double shaped around what the auth path actually reads.
 *
 * The important detail it reproduces is that `guild.members.cache` is **incomplete**:
 * Muse does not enable the GuildMembers intent, so a member only appears in the cache
 * once something has put them there. `members.fetch()` is what fills the gap, and tests
 * can assert it was or was not called.
 */

export interface FakeMemberSpec {
  userId: string;
  roleIds?: string[];
  isGuildManager?: boolean;
  /** When false, `members.fetch()` rejects with Discord's Unknown Member error. */
  isMember?: boolean;
  /** When true, the member is pre-seeded into the cache and no fetch is needed. */
  cached?: boolean;
  /** Voice channel the member is sitting in, if any. */
  voiceChannelId?: string | null;
}

export interface FakeGuildSpec {
  id: string;
  name: string;
  voiceChannels?: Array<{id: string; name: string}>;
  members?: FakeMemberSpec[];
}

/**
 * The genuine article, not a look-alike: MemberResolver distinguishes "not a member"
 * from a transport failure with an `instanceof DiscordAPIError` check, so a stand-in
 * would take a different branch than production does.
 */
export const unknownMemberError = () => new DiscordAPIError(
  {message: 'Unknown Member', code: 10007},
  10007,
  404,
  'GET',
  'https://discord.com/api/v10/guilds/1/members/1',
  {},
);

const makeMember = (spec: FakeMemberSpec) => ({
  id: spec.userId,
  roles: {
    cache: new Collection((spec.roleIds ?? []).map(roleId => [roleId, {id: roleId}])),
  },
  permissions: {
    has: (flag: string) => flag === 'ManageGuild' && (spec.isGuildManager ?? false),
  },
});

export const makeFakeGuild = (spec: FakeGuildSpec) => {
  const members = spec.members ?? [];
  const cachedMembers = new Collection(
    members.filter(member => member.cached).map(member => [member.userId, makeMember(member)]),
  );

  const fetch = vi.fn(async (options: {user: string} | string) => {
    const userId = typeof options === 'string' ? options : options.user;
    const found = members.find(member => member.userId === userId);

    if (!found || found.isMember === false) {
      throw unknownMemberError();
    }

    const member = makeMember(found);
    cachedMembers.set(userId, member);
    return member;
  });

  return {
    id: spec.id,
    name: spec.name,
    channels: {
      cache: new Collection((spec.voiceChannels ?? []).map(channel => [channel.id, {
        ...channel,
        // ChannelType.GuildVoice
        type: 2,
        members: new Collection(),
      }])),
    },
    members: {cache: cachedMembers, fetch},
    voiceStates: {
      cache: new Collection(
        members
          .filter(member => member.voiceChannelId)
          .map(member => [member.userId, {id: member.userId, channelId: member.voiceChannelId}]),
      ),
    },
  };
};

export type FakeGuild = ReturnType<typeof makeFakeGuild>;

export const makeFakeClient = (guilds: FakeGuild[], botUserId = 'bot-user-id') => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  return {
    user: {id: botUserId},
    guilds: {cache: new Collection(guilds.map(guild => [guild.id, guild]))},
    on(event: string, handler: (...args: unknown[]) => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(handler);
      listeners.set(event, existing);
      return this;
    },
    /** Fires a gateway event at whatever registered for it. */
    emitGateway(event: string, ...args: unknown[]) {
      for (const handler of listeners.get(event) ?? []) {
        handler(...args);
      }
    },
  };
};

export type FakeClient = ReturnType<typeof makeFakeClient>;
