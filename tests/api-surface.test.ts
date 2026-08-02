import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {WebSocket} from 'ws';

const fake = vi.hoisted(async () => {
  const {makeFakePrisma} = await import('./helpers/fake-prisma.js');
  return makeFakePrisma();
});

vi.mock('../src/utils/db.js', async () => ({prisma: (await fake).prisma}));

import PlayerManager from '../src/managers/player.js';
import Player, {MediaSource, QueuedSongInput} from '../src/services/player.js';
import ApiCommandHandler, {
  ForbiddenError,
  GuildUnavailableError,
  UnknownTrackError,
  VoiceChannelRequiredError,
} from '../src/api/commands.js';
import ApiServer from '../src/api/server.js';
import MemberResolver, {MEMBER_CACHE_TTL_MS} from '../src/api/auth/member-resolver.js';
import CapabilityResolver from '../src/api/auth/capabilities.js';
import SessionStore from '../src/api/auth/sessions.js';
import DiscordOAuth, {FetchLike, STATE_TTL_MS} from '../src/api/auth/oauth.js';
import {serializeGuildState} from '../src/api/serialize.js';
import {
  AuthenticatedUser,
  CAPABILITIES,
  ErrorCode,
  getPositionMs,
  GuildCapabilities,
  PROTOCOL_VERSION,
  ServerMessage,
} from '../src/api/protocol.js';
import {makeFakeClient, makeFakeGuild} from './helpers/fake-discord.js';

const db = await fake;

const ALICE: AuthenticatedUser = {userId: 'user-alice', displayName: 'Alice', avatarUrl: null};
const BOB: AuthenticatedUser = {userId: 'user-bob', displayName: 'Bob', avatarUrl: null};
const CLIENT_STATE = 'a'.repeat(64);
const DESKTOP_CLIENT_STATE = 'b'.repeat(64);

const ALL_CAPABILITIES: GuildCapabilities = {granted: [...CAPABILITIES], isGuildManager: true};
const DEFAULT_ONLY: GuildCapabilities = {granted: ['add', 'removeOwn'], isGuildManager: false};

const makeSong = (title: string, overrides: Partial<QueuedSongInput> = {}): QueuedSongInput => ({
  title,
  artist: 'Artist',
  url: title.toLowerCase().replaceAll(' ', '-'),
  length: 100,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: MediaSource.Youtube,
  addedInChannelId: 'text-channel',
  requestedBy: 'requester',
  requestSource: 'discord',
  ...overrides,
});

const makePlayerManager = () => new PlayerManager({} as never, {findAudioFallback: vi.fn()} as never);

const jsonResponse = (body: unknown, ok = true, status = 200) => ({
  ok,
  status,
  async text() {
    return JSON.stringify(body);
  },
});

const makeHandler = (
  client: unknown,
  playerManager: PlayerManager,
  addQueryToQueue: unknown = {},
  members = new MemberResolver(client as never),
  capabilities = new CapabilityResolver(),
) => new ApiCommandHandler({
  client: client as never,
  playerManager,
  addQueryToQueue: addQueryToQueue as never,
  members,
  capabilities,
});

beforeEach(() => {
  db.reset();
});

describe('protocol', () => {
  it('interpolates position from the anchor while playing', () => {
    const startedAt = 1_000_000;

    expect(getPositionMs({trackStartedAt: startedAt, pausedAt: null}, startedAt + 7_500)).toBe(7_500);
  });

  it('freezes position at the pause timestamp, however long ago it was', () => {
    const startedAt = 1_000_000;
    const anchor = {trackStartedAt: startedAt, pausedAt: startedAt + 3_000};

    expect(getPositionMs(anchor, startedAt + 500_000)).toBe(3_000);
  });

  it('has no position when nothing is loaded', () => {
    expect(getPositionMs({trackStartedAt: null, pausedAt: null})).toBeNull();
  });

  it('declares a protocol version the frontend can refuse on', () => {
    // Bumped by this change; a client pinned to 1 must fail loudly rather than guess.
    expect(PROTOCOL_VERSION).toBe(2);
  });
});

describe('state serialization', () => {
  it('sends the full track list and a cursor, not just the upcoming tracks', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.add(makeSong('Third'));
    player.manualForward(1);

    const state = serializeGuildState(player, {id: 'guild-1', name: 'Test Guild'}, DEFAULT_ONLY);

    expect(state.tracks.map(track => track.title)).toEqual(['First', 'Second', 'Third']);
    expect(state.currentIndex).toBe(1);
    // Documented relationship with Muse's upcoming-only getQueue().
    expect(state.tracks.slice(state.currentIndex + 1).map(track => track.title))
      .toEqual(player.getQueue().map(track => track.title));
  });

  it('gives every track a stable ID that survives reordering', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.add(makeSong('Third'));

    const before = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;
    player.move(1, 2);
    const after = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;

    expect(new Set(before.map(track => track.id)).size).toBe(3);
    expect(after.map(track => track.title)).toEqual(['First', 'Third', 'Second']);
    // Same entries, reordered — the IDs travel with the songs, not the slots.
    expect(new Set(after.map(track => track.id))).toEqual(new Set(before.map(track => track.id)));
  });

  it('gives two copies of the same song distinct IDs', () => {
    const player = new Player({} as never, 'guild-1');
    const song = makeSong('Twice');
    player.add(song);
    player.add(song);

    const [first, second] = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;

    expect(first.id).not.toBe(second.id);
  });

  it('resolves positional Discord mutations to the same stable entry IDs', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.add(makeSong('Third'));
    const before = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;
    const secondId = before[1].id;

    player.move(1, 2);
    const afterMove = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;
    expect(afterMove[2].id).toBe(secondId);

    player.removeFromQueue(2);
    const afterRemove = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;
    expect(afterRemove.map(entry => entry.id)).not.toContain(secondId);
  });

  it('never includes a playback position field', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('First'));

    const state = serializeGuildState(player, {id: 'guild-1', name: 'Test Guild'}, DEFAULT_ONLY);

    expect(state).not.toHaveProperty('position');
    expect(state).not.toHaveProperty('positionSeconds');
    expect(state.anchor).toEqual({trackStartedAt: null, pausedAt: null});
  });

  it('carries the requesting user on app-added tracks', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('From app', {
      requestSource: 'app',
      addedInChannelId: null,
      requestedBy: ALICE.userId,
    }));

    const [track] = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY).tracks;

    expect(track.requestSource).toBe('app');
    expect(track.addedInChannelId).toBeNull();
    expect(track.requestedBy).toBe(ALICE.userId);
  });

  it('embeds the recipient\'s own capabilities, not a global set', () => {
    const player = new Player({} as never, 'guild-1');

    const forManager = serializeGuildState(player, {id: 'guild-1', name: 'G'}, ALL_CAPABILITIES);
    const forMember = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY);

    expect(forManager.capabilities.isGuildManager).toBe(true);
    expect(forMember.capabilities.granted).toEqual(['add', 'removeOwn']);
  });

  it('separates requested volume from the ducked volume actually applied', () => {
    const player = new Player({} as never, 'guild-1');
    player.add(makeSong('First'));
    player.setVolume(80);
    Object.assign(player, {currentChannel: {id: 'voice'}, channelToSpeakingUsers: new Map([['voice', new Set(['someone'])]])});
    player.suppressVoiceWhenPeopleAreSpeaking(20);

    const state = serializeGuildState(player, {id: 'guild-1', name: 'G'}, DEFAULT_ONLY);

    expect(state.requestedVolume).toBe(80);
    expect(state.effectiveVolume).toBe(20);
    expect(state.isDucking).toBe(true);
  });
});

describe('command authorization', () => {
  it('refuses a guild the bot is not in, without creating a player for it', async () => {
    const playerManager = makePlayerManager();
    const get = vi.spyOn(playerManager, 'get');
    const client = makeFakeClient([makeFakeGuild({id: 'guild-1', name: 'Real'})]);

    await expect(makeHandler(client, playerManager).execute(ALICE, 'not-a-real-guild', {action: 'pause'}))
      .rejects.toThrow(GuildUnavailableError);
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses a guild the bot is in but the caller is not, without creating a player', async () => {
    const playerManager = makePlayerManager();
    const get = vi.spyOn(playerManager, 'get');
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: BOB.userId, isGuildManager: true}],
    })]);

    await expect(makeHandler(client, playerManager).execute(ALICE, 'guild-1', {action: 'pause'}))
      .rejects.toThrow(GuildUnavailableError);
    expect(get).not.toHaveBeenCalled();
  });

  it('does not reveal whether a guild exists when the caller is not in it', async () => {
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: BOB.userId}],
    })]);
    const handler = makeHandler(client, makePlayerManager());

    const outsider = await handler.execute(ALICE, 'guild-1', {action: 'pause'}).catch((error: unknown) => error);
    const nonexistent = await handler.execute(ALICE, 'guild-999', {action: 'pause'}).catch((error: unknown) => error);

    // Same class, so the wire error code is identical either way.
    expect(outsider).toBeInstanceOf(GuildUnavailableError);
    expect(nonexistent).toBeInstanceOf(GuildUnavailableError);
  });

  it('falls back to a member fetch when the cache has not seen the user', async () => {
    const guild = makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      // Deliberately not cached: without the GuildMembers intent this is the normal case.
      members: [{userId: ALICE.userId, isGuildManager: true, cached: false}],
    });
    const handler = makeHandler(makeFakeClient([guild]), makePlayerManager());

    const caller = await handler.authorizeGuild(ALICE, 'guild-1');

    expect(guild.members.fetch).toHaveBeenCalledWith({user: ALICE.userId, force: false});
    expect(caller.capabilities.isGuildManager).toBe(true);
  });

  it('rejects a well-formed command when the caller lacks the capability', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Someone else\'s song', {requestedBy: BOB.userId}));
    player.status = 0; // PLAYING

    const error = await makeHandler(client, playerManager)
      .execute(ALICE, 'guild-1', {action: 'skip'})
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).capability).toBe('skip');
    // Rejected before the player moved.
    expect(player.getCurrent()?.title).toBe('Someone else\'s song');
  });

  it('lets anyone skip a track they added themselves', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Alice picked this', {requestedBy: ALICE.userId}));
    player.add(makeSong('Next up', {requestedBy: BOB.userId}));
    player.status = 1; // PAUSED, so forward() does not try to stream

    await makeHandler(client, playerManager).execute(ALICE, 'guild-1', {action: 'skip'});

    expect(player.getCurrent()?.title).toBe('Next up');
  });

  it('does not let a self-skip become a multi-track skip over other people\'s songs', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Alice picked this', {requestedBy: ALICE.userId}));
    player.add(makeSong('Bob picked this', {requestedBy: BOB.userId}));
    player.add(makeSong('And this', {requestedBy: BOB.userId}));
    player.status = 1;

    await expect(makeHandler(client, playerManager).execute(ALICE, 'guild-1', {action: 'skip', count: 2}))
      .rejects.toBeInstanceOf(ForbiddenError);
    expect(player.getCurrent()?.title).toBe('Alice picked this');
  });

  it('lets anyone remove their own tracks but not someone else\'s', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Playing', {requestedBy: BOB.userId}));
    const mine = player.add(makeSong('Mine', {requestedBy: ALICE.userId}));
    const theirs = player.add(makeSong('Theirs', {requestedBy: BOB.userId}));
    const handler = makeHandler(client, playerManager);

    await handler.execute(ALICE, 'guild-1', {action: 'remove', trackIds: [mine.id]});
    expect(player.getTracks().map(track => track.title)).toEqual(['Playing', 'Theirs']);

    await expect(handler.execute(ALICE, 'guild-1', {action: 'remove', trackIds: [theirs.id]}))
      .rejects.toBeInstanceOf(ForbiddenError);
    expect(player.getTracks().map(track => track.title)).toEqual(['Playing', 'Theirs']);
  });

  it('refuses a mixed removal that includes someone else\'s track', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Playing', {requestedBy: BOB.userId}));
    const mine = player.add(makeSong('Mine', {requestedBy: ALICE.userId}));
    const theirs = player.add(makeSong('Theirs', {requestedBy: BOB.userId}));

    await expect(makeHandler(client, playerManager)
      .execute(ALICE, 'guild-1', {action: 'remove', trackIds: [mine.id, theirs.id]}))
      .rejects.toBeInstanceOf(ForbiddenError);
    // All or nothing: the permitted half must not go through either.
    expect(player.getTracks()).toHaveLength(3);
  });

  it('grants everything to a member with Manage Server', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Someone else\'s', {requestedBy: BOB.userId}));
    player.add(makeSong('Next'));
    player.status = 1;

    await makeHandler(client, playerManager).execute(ALICE, 'guild-1', {action: 'skip'});

    expect(player.getCurrent()?.title).toBe('Next');
  });

  it('grants a capability through a configured role', async () => {
    db.grant('guild-1', 'dj-role', 'skip');
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, roleIds: ['dj-role']}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Someone else\'s', {requestedBy: BOB.userId}));
    player.add(makeSong('Next'));
    player.status = 1;

    await makeHandler(client, playerManager).execute(ALICE, 'guild-1', {action: 'skip'});

    expect(player.getCurrent()?.title).toBe('Next');
  });

  it('rejects an unknown track ID instead of removing whatever moved into that slot', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Playing'));
    player.add(makeSong('Still here'));

    await expect(makeHandler(client, playerManager)
      .execute(ALICE, 'guild-1', {action: 'remove', trackIds: ['a-track-that-was-removed']}))
      .rejects.toBeInstanceOf(UnknownTrackError);
    expect(player.getTracks()).toHaveLength(2);
  });

  it('removes several tracks at once without indexes shifting underneath', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Playing'));
    const a = player.add(makeSong('A'));
    player.add(makeSong('B'));
    const c = player.add(makeSong('C'));

    await makeHandler(client, playerManager)
      .execute(ALICE, 'guild-1', {action: 'remove', trackIds: [a.id, c.id]});

    expect(player.getTracks().map(track => track.title)).toEqual(['Playing', 'B']);
  });

  it('moves the intended stable queue-entry ID after the queue order changes', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);
    const player = playerManager.get('guild-1');
    player.add(makeSong('Playing'));
    player.add(makeSong('A'));
    const target = player.add(makeSong('B'));
    player.add(makeSong('C'));
    player.shuffle();

    await makeHandler(client, playerManager)
      .execute(ALICE, 'guild-1', {action: 'move', trackId: target.id, toPosition: 1});

    expect(player.getQueue()[0].id).toBe(target.id);
    expect(player.getQueue()[0].title).toBe('B');
  });

  it('attributes app requests to the authenticated user, not the bot', async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true}],
    })]);

    await makeHandler(client, makePlayerManager(), {enqueue})
      .execute(ALICE, 'guild-1', {action: 'add', query: '  spaced  ', voiceChannelId: 'voice-a'});

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      query: 'spaced',
      requestedBy: ALICE.userId,
      requestSource: 'app',
      addedInChannelId: null,
    }));
  });

  it('asks for a voice channel instead of guessing one', async () => {
    const guild = makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      voiceChannels: [{id: 'voice-a', name: 'General'}, {id: 'voice-b', name: 'Music'}],
      members: [{userId: ALICE.userId, cached: true}],
    });
    const enqueue = vi.fn(async ({resolveVoiceChannel}: {resolveVoiceChannel: () => unknown}) => {
      resolveVoiceChannel();
    });

    const error = await makeHandler(makeFakeClient([guild]), makePlayerManager(), {enqueue})
      .execute(ALICE, 'guild-1', {action: 'add', query: 'a song'})
      .catch((error: unknown) => error);

    expect(error).toBeInstanceOf(VoiceChannelRequiredError);
    expect((error as VoiceChannelRequiredError).voiceChannels.map(channel => channel.name))
      .toEqual(['General', 'Music']);
  });

  it('routes loop modes onto the same flags the slash commands set', async () => {
    const playerManager = makePlayerManager();
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);
    const handler = makeHandler(client, playerManager);
    const player = playerManager.get('guild-1');
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.status = 0; // PLAYING

    await handler.execute(ALICE, 'guild-1', {action: 'setLoop', mode: 'track'});
    expect([player.loopCurrentSong, player.loopCurrentQueue]).toEqual([true, false]);

    await handler.execute(ALICE, 'guild-1', {action: 'setLoop', mode: 'tracks'});
    expect([player.loopCurrentSong, player.loopCurrentQueue]).toEqual([false, true]);

    await handler.execute(ALICE, 'guild-1', {action: 'setLoop', mode: 'off'});
    expect([player.loopCurrentSong, player.loopCurrentQueue]).toEqual([false, false]);
  });

  it('surfaces the player\'s own wording so the app can show what Discord shows', async () => {
    const client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Real',
      members: [{userId: ALICE.userId, cached: true, isGuildManager: true}],
    })]);

    await expect(makeHandler(client, makePlayerManager()).execute(ALICE, 'guild-1', {action: 'pause'}))
      .rejects.toThrow('not currently playing');
  });
});

describe('websocket server', () => {
  let server: ApiServer;
  let playerManager: PlayerManager;
  let sessions: SessionStore;
  let oauth: DiscordOAuth;
  let members: MemberResolver;
  let capabilities: CapabilityResolver;
  let client: ReturnType<typeof makeFakeClient>;
  let sockets: WebSocket[] = [];

  /**
   * The server sends hello and state the instant the socket opens, so every frame is
   * buffered from creation. A listener attached after `connect()` resolves would race
   * against messages already delivered.
   */
  const inbox = new WeakMap<WebSocket, ServerMessage[]>();

  const track = (socket: WebSocket) => {
    sockets.push(socket);
    const received: ServerMessage[] = [];
    inbox.set(socket, received);
    socket.on('message', data => {
      received.push(JSON.parse(data.toString()) as ServerMessage);
    });

    return socket;
  };

  const open = async (socket: WebSocket): Promise<WebSocket> => {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
      socket.once('unexpected-response', (_request, response) => {
        reject(new Error(`unexpected-response ${response.statusCode ?? 0}`));
      });
    });

    return socket;
  };

  const connectWithToken = async (token: string | null): Promise<WebSocket> => open(track(
    new WebSocket(`ws://127.0.0.1:${server.port}`, {
      headers: token === null ? {} : {authorization: `Bearer ${token}`},
    }),
  ));

  const connectAs = async (user: AuthenticatedUser): Promise<WebSocket> => {
    const {accessToken} = await sessions.issue(user);
    return connectWithToken(accessToken);
  };

  const messagesFor = (socket: WebSocket) => inbox.get(socket) ?? [];

  const nextMessage = async (socket: WebSocket, predicate: (message: ServerMessage) => boolean): Promise<ServerMessage> => {
    const deadline = Date.now() + 4_000;

    for (;;) {
      const match = messagesFor(socket).find(message => predicate(message));

      if (match) {
        return match;
      }

      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for message; got ${JSON.stringify(messagesFor(socket).map(message => message.type))}`);
      }

      await new Promise(resolve => {
        setTimeout(resolve, 10);
      });
    }
  };

  const startServer = async ({
    ttlSeconds = 3_600,
    oauthFetch,
  }: {ttlSeconds?: number; oauthFetch?: FetchLike} = {}) => {
    playerManager = makePlayerManager();
    sessions = new SessionStore({ttlSeconds, refreshTtlSeconds: 2_592_000});
    members = new MemberResolver(client as never);
    capabilities = new CapabilityResolver();
    oauth = new DiscordOAuth(
      {clientId: 'client-id', clientSecret: 'client-secret', publicUrl: 'http://127.0.0.1:3001'},
      oauthFetch,
    );
    server = new ApiServer({
      options: {
        port: 0,
        host: '127.0.0.1',
        webRedirectUrl: 'https://app.example/callback',
        desktopRedirectUrl: 'musique://auth/callback',
      },
      client: client as never,
      playerManager,
      handler: makeHandler(client, playerManager, {}, members, capabilities),
      sessions,
      oauth,
    });
    await server.start();
  };

  beforeEach(async () => {
    db.reset();
    client = makeFakeClient([
      makeFakeGuild({
        id: 'guild-1',
        name: 'Alice And Bob',
        members: [
          {userId: ALICE.userId, cached: true, isGuildManager: true},
          {userId: BOB.userId, cached: true},
        ],
      }),
      makeFakeGuild({
        id: 'guild-2',
        name: 'Bob Only',
        members: [{userId: BOB.userId, cached: true, isGuildManager: true}],
      }),
    ]);
    await startServer();
  });

  afterEach(async () => {
    for (const socket of sockets) {
      socket.terminate();
    }

    sockets = [];
    await server.stop();
  });

  it('serves an unauthenticated health check', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ok: true, protocolVersion: PROTOCOL_VERSION});
  });

  it('rejects missing or malformed client state without creating a pending login', async () => {
    const missing = await fetch(`http://127.0.0.1:${server.port}/auth/login`, {redirect: 'manual'});
    const malformed = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?client_state=${'A'.repeat(64)}`,
      {redirect: 'manual'},
    );

    expect(missing.status).toBe(400);
    expect(malformed.status).toBe(400);
    await expect(missing.json()).resolves.toMatchObject({code: 'OAUTH_ERROR'});
    await expect(malformed.json()).resolves.toMatchObject({code: 'OAUTH_ERROR'});
    expect(oauth.states.size).toBe(0);
  });

  it('builds exact callbacks and enables silent mode only for silent=1', async () => {
    const web = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?mode=web&client_state=${CLIENT_STATE}&silent=true`,
      {redirect: 'manual'},
    );
    const desktop = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?mode=desktop&client_state=${DESKTOP_CLIENT_STATE}&silent=1`,
      {redirect: 'manual'},
    );

    expect(web.status).toBe(302);
    expect(web.headers.get('cache-control')).toBe('no-store');
    const webAuthorize = new URL(web.headers.get('location')!);
    const desktopAuthorize = new URL(desktop.headers.get('location')!);
    expect(webAuthorize.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:3001/auth/callback');
    expect(desktopAuthorize.searchParams.get('redirect_uri'))
      .toBe('http://127.0.0.1:3001/auth/callback/desktop');
    expect(webAuthorize.searchParams.get('prompt')).toBe('consent');
    expect(desktopAuthorize.searchParams.get('prompt')).toBe('none');
    expect(webAuthorize.searchParams.get('state')).not.toBe(CLIENT_STATE);
    expect(desktopAuthorize.searchParams.get('state')).not.toBe(DESKTOP_CLIENT_STATE);
  });

  it('completes an OAuth callback with a Muse session and never the Discord token', async () => {
    const oauthFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({access_token: 'discord-access-token'}))
      .mockResolvedValueOnce(jsonResponse({
        id: ALICE.userId,
        username: 'alice',
        global_name: ALICE.displayName,
        avatar: null,
      }))
      .mockResolvedValueOnce(jsonResponse([{id: 'guild-1', name: 'Alice And Bob'}]));
    await server.stop();
    await startServer({oauthFetch: oauthFetch as unknown as FetchLike});

    const login = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?client_state=${CLIENT_STATE}`,
      {redirect: 'manual'},
    );
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=valid-code&state=${encodeURIComponent(state)}`,
      {redirect: 'manual'},
    );

    expect(callback.status).toBe(302);
    const location = callback.headers.get('location')!;
    expect(location).toMatch(/^https:\/\/app\.example\/callback#/u);
    expect(location).not.toContain('discord-access-token');
    expect(location).not.toContain('valid-code');
    const params = new URLSearchParams(new URL(location).hash.slice(1));
    expect(Object.fromEntries(params)).toMatchObject({
      state: CLIENT_STATE,
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      expires_at: expect.any(String),
      refresh_expires_at: expect.any(String),
    });
    const accessToken = params.get('access_token');
    expect(accessToken).toBeTruthy();

    const session = await fetch(`http://127.0.0.1:${server.port}/auth/session`, {
      headers: {authorization: `Bearer ${accessToken!}`},
    });
    expect(session.status).toBe(200);
    await expect(session.json()).resolves.toMatchObject({user: ALICE});
  });

  it('returns the client state and Muse session fields in the desktop query string', async () => {
    const oauthFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({access_token: 'desktop-discord-token'}))
      .mockResolvedValueOnce(jsonResponse({
        id: ALICE.userId,
        username: 'alice',
        global_name: ALICE.displayName,
        avatar: null,
      }))
      .mockResolvedValueOnce(jsonResponse([]));
    await server.stop();
    await startServer({oauthFetch: oauthFetch as unknown as FetchLike});

    const login = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?mode=desktop&client_state=${DESKTOP_CLIENT_STATE}`,
      {redirect: 'manual'},
    );
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback/desktop?code=desktop-code&state=${encodeURIComponent(state)}`,
      {redirect: 'manual'},
    );

    expect(callback.status).toBe(302);
    const location = callback.headers.get('location')!;
    const redirect = new URL(location);
    expect(`${redirect.protocol}//${redirect.host}${redirect.pathname}`).toBe('musique://auth/callback');
    expect(Object.fromEntries(redirect.searchParams)).toMatchObject({
      state: DESKTOP_CLIENT_STATE,
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      expires_at: expect.any(String),
      refresh_expires_at: expect.any(String),
    });
    expect(location).not.toContain('desktop-discord-token');
    expect(location).not.toContain('desktop-code');
  });

  it('rejects invalid, expired, and replayed OAuth state values', async () => {
    const invalid = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=unused&state=not-issued`,
    );
    expect(invalid.status).toBe(403);

    const expiredState = oauth.states.create(
      'web',
      'http://127.0.0.1:3001/auth/callback',
      {clientState: CLIENT_STATE, silent: false},
      Date.now() - STATE_TTL_MS - 1,
    );
    const expired = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=unused&state=${encodeURIComponent(expiredState)}`,
    );
    expect(expired.status).toBe(403);

    const login = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?client_state=${CLIENT_STATE}`,
      {redirect: 'manual'},
    );
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const denied = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?state=${encodeURIComponent(state)}&error=access_denied`,
      {redirect: 'manual'},
    );
    expect(denied.status).toBe(302);
    const denial = new URLSearchParams(new URL(denied.headers.get('location')!).hash.slice(1));
    expect(Object.fromEntries(denial)).toEqual({error: 'access_denied', state: CLIENT_STATE});
    const replay = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=unused&state=${encodeURIComponent(state)}`,
    );
    expect(replay.status).toBe(403);

    const desktopLogin = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?mode=desktop&client_state=${DESKTOP_CLIENT_STATE}`,
      {redirect: 'manual'},
    );
    const desktopState = new URL(desktopLogin.headers.get('location')!).searchParams.get('state')!;
    const mismatchedMode = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=unused&state=${encodeURIComponent(desktopState)}`,
    );
    expect(mismatchedMode.status).toBe(403);
  });

  it('redirects a silent denial safely without issuing a session', async () => {
    const login = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?mode=desktop&client_state=${DESKTOP_CLIENT_STATE}&silent=1`,
      {redirect: 'manual'},
    );
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback/desktop?error=login_required&error_description=private&state=${encodeURIComponent(state)}`,
      {redirect: 'manual'},
    );

    expect(callback.status).toBe(302);
    expect(Object.fromEntries(new URL(callback.headers.get('location')!).searchParams)).toEqual({
      error: 'login_required',
      state: DESKTOP_CLIENT_STATE,
    });
    expect(db.sessions.size).toBe(0);
  });

  it('redirects exchange failures as authentication_failed without leaking details', async () => {
    const oauthFetch = vi.fn().mockResolvedValueOnce(
      jsonResponse({error: 'invalid_grant', secret: 'must-not-leak'}, false, 400),
    );
    await server.stop();
    await startServer({oauthFetch: oauthFetch as unknown as FetchLike});
    const login = await fetch(
      `http://127.0.0.1:${server.port}/auth/login?client_state=${CLIENT_STATE}`,
      {redirect: 'manual'},
    );
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;

    const callback = await fetch(
      `http://127.0.0.1:${server.port}/auth/callback?code=invalid&state=${encodeURIComponent(state)}`,
      {redirect: 'manual'},
    );

    expect(callback.status).toBe(302);
    const location = callback.headers.get('location')!;
    expect(Object.fromEntries(new URLSearchParams(new URL(location).hash.slice(1)))).toEqual({
      error: 'authentication_failed',
      state: CLIENT_STATE,
    });
    expect(location).not.toContain('invalid');
    expect(location).not.toContain('must-not-leak');
    expect(db.sessions.size).toBe(0);
  });

  it('allows CORS only for the configured web client origin', async () => {
    const allowed = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
      method: 'OPTIONS',
      headers: {origin: 'https://app.example'},
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.example');

    const denied = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
      method: 'OPTIONS',
      headers: {origin: 'https://evil.example'},
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('rejects an unauthenticated upgrade with a structured, non-cacheable error', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    const result = await new Promise<{body: string; cacheControl?: string; status?: number}>((resolve, reject) => {
      socket.once('open', () => {
        reject(new Error('unauthenticated socket unexpectedly opened'));
      });
      socket.once('error', reject);
      socket.once('unexpected-response', (_request, response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          body += chunk;
        });
        response.once('end', () => {
          resolve({
            body,
            cacheControl: response.headers['cache-control'],
            status: response.statusCode,
          });
        });
      });
    });

    expect(result).toEqual({body: '{"code":"UNAUTHORIZED"}', cacheControl: 'no-store', status: 401});
  });

  it('rejects the upgrade when the token is not one we issued', async () => {
    await expect(connectWithToken('not.a-real-token')).rejects.toThrow('unexpected-response 401');
  });

  it('rejects the upgrade when the session has expired', async () => {
    const {accessToken} = await sessions.issue(ALICE);
    const [sessionId] = accessToken.split('.');
    db.sessions.get(sessionId)!.expiresAt = new Date(Date.now() - 1_000);

    await expect(connectWithToken(accessToken)).rejects.toThrow('unexpected-response 401');
  });

  it('rejects the upgrade when the session has been revoked', async () => {
    const {accessToken} = await sessions.issue(ALICE);
    await sessions.revoke(accessToken.split('.')[0]);

    await expect(connectWithToken(accessToken)).rejects.toThrow('unexpected-response 401');
  });

  it('prunes sessions past their refresh window when the API starts', async () => {
    const {accessToken} = await sessions.issue(ALICE);
    const [sessionId] = accessToken.split('.');
    db.sessions.get(sessionId)!.refreshExpiresAt = new Date(Date.now() - 1_000);

    await server.stop();
    await startServer();

    expect(db.sessions.has(sessionId)).toBe(false);
  });

  it('accepts the token as a query parameter for browser clients that cannot set headers', async () => {
    const {accessToken} = await sessions.issue(ALICE);

    const socket = await open(track(new WebSocket(
      `ws://127.0.0.1:${server.port}/?access_token=${encodeURIComponent(accessToken)}`,
    )));

    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('greets with the resolved identity and only the guilds that user is in', async () => {
    const socket = await connectAs(ALICE);

    const hello = await nextMessage(socket, message => message.type === 'hello');

    expect(hello).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      botUserId: 'bot-user-id',
      user: {userId: ALICE.userId, displayName: 'Alice'},
      guilds: [{guildId: 'guild-1', guildName: 'Alice And Bob'}],
    });
  });

  it('never sends state for a guild the user is not in', async () => {
    playerManager.get('guild-2').add(makeSong('Bob\'s private queue'));
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'hello');

    // Give the guild-2 broadcast every chance to arrive.
    playerManager.get('guild-2').add(makeSong('Another one'));
    await new Promise(resolve => {
      setTimeout(resolve, 300);
    });

    const guildIds = messagesFor(socket)
      .filter((message): message is Extract<ServerMessage, {type: 'state'}> => message.type === 'state')
      .map(message => message.state.guildId);

    expect(guildIds).not.toContain('guild-2');
    expect(new Set(guildIds)).toEqual(new Set(['guild-1']));
  });

  it('gives two users watching the same guild their own capabilities', async () => {
    const aliceSocket = await connectAs(ALICE);
    const bobSocket = await connectAs(BOB);

    const aliceState = await nextMessage(aliceSocket, message => message.type === 'state') as Extract<ServerMessage, {type: 'state'}>;
    const bobState = await nextMessage(bobSocket, message => message.type === 'state' && message.state.guildId === 'guild-1') as Extract<ServerMessage, {type: 'state'}>;

    expect(aliceState.state.capabilities.isGuildManager).toBe(true);
    expect(aliceState.state.capabilities.granted).toEqual([...CAPABILITIES]);
    expect(bobState.state.capabilities.isGuildManager).toBe(false);
    expect(bobState.state.capabilities.granted).toEqual(['add', 'removeOwn']);
  });

  it('pushes a complete scope replacement and stops broadcasts after membership removal', async () => {
    const member = {userId: ALICE.userId, cached: true, isMember: true};
    await server.stop();
    client = makeFakeClient([makeFakeGuild({
      id: 'guild-1',
      name: 'Temporary membership',
      members: [member],
    })]);
    await startServer();
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');

    member.isMember = false;
    await members.resolve('guild-1', ALICE.userId, Date.now() + MEMBER_CACHE_TTL_MS + 1);
    await (server as unknown as {refreshConnections: () => Promise<void>}).refreshConnections();

    const scope = await nextMessage(socket, message => message.type === 'scope') as Extract<ServerMessage, {type: 'scope'}>;
    expect(scope.guilds).toEqual([]);
    const stateCount = messagesFor(socket).filter(message => message.type === 'state').length;
    playerManager.get('guild-1').add(makeSong('Must not leak'));
    await new Promise(resolve => {
      setTimeout(resolve, 50);
    });
    expect(messagesFor(socket).filter(message => message.type === 'state')).toHaveLength(stateCount);
  });

  it('pushes a personalized replacement snapshot after capabilities change', async () => {
    const socket = await connectAs(BOB);
    const initial = await nextMessage(
      socket,
      message => message.type === 'state' && message.state.guildId === 'guild-1',
    ) as Extract<ServerMessage, {type: 'state'}>;
    expect(initial.state.capabilities.granted).not.toContain('skip');

    db.grant('guild-1', 'dj', 'skip');
    client.guilds.cache.get('guild-1')!.members.cache.get(BOB.userId)!.roles.cache.set('dj', {id: 'dj'});
    members.invalidate('guild-1', BOB.userId);
    capabilities.invalidateGuild('guild-1');
    await (server as unknown as {refreshConnections: () => Promise<void>}).refreshConnections();

    const replacement = await nextMessage(
      socket,
      message => message.type === 'state'
        && message.state.guildId === 'guild-1'
        && message.state.capabilities.granted.includes('skip'),
    ) as Extract<ServerMessage, {type: 'state'}>;
    expect(replacement.state.capabilities.granted).toContain('skip');
  });

  it('sends the full state on connect', async () => {
    playerManager.get('guild-1').add(makeSong('Already queued'));

    const socket = await connectAs(ALICE);

    const state = await nextMessage(socket, message => message.type === 'state');
    expect(state).toMatchObject({
      type: 'state',
      state: {guildId: 'guild-1', tracks: [{title: 'Already queued'}]},
    });
  });

  it('broadcasts a fresh snapshot when the player changes', async () => {
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');

    playerManager.get('guild-1').add(makeSong('Added later'));

    const state = await nextMessage(
      socket,
      message => message.type === 'state' && message.state.tracks.length === 1,
    );
    expect(state).toMatchObject({state: {tracks: [{title: 'Added later'}]}});
  });

  it('coalesces a burst of changes into a single broadcast', async () => {
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');
    const before = messagesFor(socket).length;

    const player = playerManager.get('guild-1');
    player.add(makeSong('One'));
    player.add(makeSong('Two'));
    player.add(makeSong('Three'));
    player.shuffle();

    await new Promise(resolve => {
      setTimeout(resolve, 400);
    });

    // Four mutations, one snapshot.
    const afterBurst = messagesFor(socket).slice(before).filter(message => message.type === 'state');
    expect(afterBurst).toHaveLength(1);
    expect(afterBurst[0]).toMatchObject({state: {tracks: [{}, {}, {}]}});
  });

  it('answers a command with an ack carrying the correlation id', async () => {
    const player = playerManager.get('guild-1');
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.status = 0; // PLAYING
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');

    socket.send(JSON.stringify({
      type: 'command',
      id: 'req-1',
      guildId: 'guild-1',
      command: {action: 'setLoop', mode: 'track'},
    }));

    const ack = await nextMessage(socket, message => message.type === 'ack');
    expect(ack).toEqual({type: 'ack', id: 'req-1'});
    expect(player.loopCurrentSong).toBe(true);
  });

  it('answers a command for a guild the user is not in with GUILD_UNAVAILABLE', async () => {
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');

    socket.send(JSON.stringify({
      type: 'command',
      id: 'req-2',
      guildId: 'guild-2',
      command: {action: 'pause'},
    }));

    const error = await nextMessage(socket, message => message.type === 'error');
    expect(error).toMatchObject({id: 'req-2', code: ErrorCode.GUILD_UNAVAILABLE});
  });

  it('answers a well-formed command the caller may not run with FORBIDDEN', async () => {
    const player = playerManager.get('guild-1');
    player.add(makeSong('Alice\'s song', {requestedBy: ALICE.userId}));
    player.add(makeSong('Next'));
    player.status = 0;
    const socket = await connectAs(BOB);
    await nextMessage(socket, message => message.type === 'state');

    socket.send(JSON.stringify({
      type: 'command',
      id: 'req-3',
      guildId: 'guild-1',
      command: {action: 'skip'},
    }));

    const error = await nextMessage(socket, message => message.type === 'error');
    expect(error).toMatchObject({
      id: 'req-3',
      code: ErrorCode.FORBIDDEN,
      data: {requiredCapability: 'skip'},
    });
    expect(player.getCurrent()?.title).toBe('Alice\'s song');
  });

  it('stops accepting commands and closes once a live session passes its expiry', async () => {
    await server.stop();
    // ~1.1s, so the session genuinely expires mid-connection rather than being
    // rejected at the handshake (which is covered separately).
    await startServer({ttlSeconds: 1});

    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'hello');

    const closed = new Promise<number>(resolve => {
      socket.once('close', code => {
        resolve(code);
      });
    });

    await new Promise(resolve => {
      setTimeout(resolve, 1_200);
    });

    socket.send(JSON.stringify({
      type: 'command',
      id: 'req-4',
      guildId: 'guild-1',
      command: {action: 'pause'},
    }));

    const error = await nextMessage(socket, message => message.type === 'error');
    expect(error).toMatchObject({id: 'req-4', code: ErrorCode.UNAUTHORIZED});
    await expect(closed).resolves.toBe(4001);
  });

  it('closes a live socket when its session is revoked through logout', async () => {
    const {accessToken} = await sessions.issue(ALICE);
    const socket = await connectWithToken(accessToken);
    await nextMessage(socket, message => message.type === 'hello');

    const closed = new Promise<number>(resolve => {
      socket.once('close', code => {
        resolve(code);
      });
    });

    const response = await fetch(`http://127.0.0.1:${server.port}/auth/logout`, {
      method: 'POST',
      headers: {authorization: `Bearer ${accessToken}`},
    });

    expect(response.status).toBe(200);
    await expect(closed).resolves.toBe(4001);
    // And the token is dead for any future handshake.
    await expect(connectWithToken(accessToken)).rejects.toThrow('unexpected-response 401');
  });

  it('answers malformed JSON with a typed error instead of dropping the socket', async () => {
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'state');

    socket.send('not json at all');

    const error = await nextMessage(socket, message => message.type === 'error');
    expect(error).toMatchObject({code: ErrorCode.BAD_REQUEST});
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('reports the user\'s voice location on connect and pushes changes', async () => {
    const guild = client.guilds.cache.get('guild-1') as never as {
      voiceStates: {cache: Map<string, unknown>};
      channels: {cache: Map<string, unknown>};
    };
    guild.channels.cache.set('voice-a', {id: 'voice-a', name: 'General', type: 2});
    guild.voiceStates.cache.set(ALICE.userId, {id: ALICE.userId, channelId: 'voice-a'});

    const socket = await connectAs(ALICE);

    const hello = await nextMessage(socket, message => message.type === 'hello');
    expect(hello).toMatchObject({
      voice: {guildId: 'guild-1', voiceChannelId: 'voice-a', voiceChannelName: 'General'},
    });

    guild.voiceStates.cache.delete(ALICE.userId);
    client.emitGateway('voiceStateUpdate', {id: ALICE.userId}, {id: ALICE.userId});

    const update = await nextMessage(socket, message => message.type === 'voiceState');
    expect(update).toEqual({type: 'voiceState', voice: null});
  });

  it('does not tell one user about another user\'s voice movements', async () => {
    const socket = await connectAs(ALICE);
    await nextMessage(socket, message => message.type === 'hello');

    client.emitGateway('voiceStateUpdate', {id: BOB.userId}, {id: BOB.userId});
    await new Promise(resolve => {
      setTimeout(resolve, 100);
    });

    expect(messagesFor(socket).filter(message => message.type === 'voiceState')).toHaveLength(0);
  });

  it('scopes the HTTP state snapshot to the caller', async () => {
    playerManager.get('guild-1').add(makeSong('Shared'));
    playerManager.get('guild-2').add(makeSong('Bob only'));
    const {accessToken} = await sessions.issue(ALICE);

    const response = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
      headers: {authorization: `Bearer ${accessToken}`},
    });

    expect(response.status).toBe(200);
    const body = await response.json() as {states: Array<{guildId: string}>};
    expect(body.states.map(state => state.guildId)).toEqual(['guild-1']);
  });

  it('requires a token for the HTTP state snapshot', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/state`);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({code: ErrorCode.UNAUTHORIZED});
  });

  it('does not accept query-string session tokens on ordinary HTTP endpoints', async () => {
    const {accessToken} = await sessions.issue(ALICE);
    const response = await fetch(
      `http://127.0.0.1:${server.port}/api/state?access_token=${encodeURIComponent(accessToken)}`,
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({code: ErrorCode.UNAUTHORIZED});
  });

  it('has no shared-secret authentication path', async () => {
    const socket = track(new WebSocket(`ws://127.0.0.1:${server.port}?secret=old-secret`, {
      headers: {'x-muse-api-secret': 'old-secret'},
    }));

    await expect(open(socket)).rejects.toThrow('unexpected-response 401');

    const response = await fetch(`http://127.0.0.1:${server.port}/api/state?secret=old-secret`, {
      headers: {'x-muse-api-secret': 'old-secret'},
    });
    expect(response.status).toBe(401);
  });
});
