import {describe, expect, it, vi, beforeEach} from 'vitest';

const fake = vi.hoisted(async () => {
  const {makeFakePrisma} = await import('./helpers/fake-prisma.js');
  return makeFakePrisma();
});

vi.mock('../src/utils/db.js', async () => ({prisma: (await fake).prisma}));

import DiscordOAuth, {FetchLike, OAuthError, parseRedirectMode, STATE_TTL_MS, StateStore} from '../src/api/auth/oauth.js';
import SessionStore from '../src/api/auth/sessions.js';
import MemberResolver, {MEMBER_CACHE_TTL_MS, MEMBER_MISS_TTL_MS} from '../src/api/auth/member-resolver.js';
import CapabilityResolver, {CAPABILITY_FOR_ACTION} from '../src/api/auth/capabilities.js';
import {AuthenticatedUser, CAPABILITIES, ClientCommand, OAUTH_SCOPES} from '../src/api/protocol.js';
import {makeFakeClient, makeFakeGuild} from './helpers/fake-discord.js';

const db = await fake;

const ALICE: AuthenticatedUser = {userId: 'user-alice', displayName: 'Alice', avatarUrl: null};
const CLIENT_STATE = 'a'.repeat(64);

beforeEach(() => {
  db.reset();
});

const makeOAuth = (fetchImpl?: FetchLike) => new DiscordOAuth(
  {clientId: 'client-id', clientSecret: 'super-secret', publicUrl: 'https://muse.example'},
  fetchImpl ?? (vi.fn() as unknown as FetchLike),
);

const jsonResponse = (body: unknown, ok = true, status = 200) => ({
  ok,
  status,
  async text() {
    return JSON.stringify(body);
  },
});

describe('OAuth state (CSRF)', () => {
  it('rejects a callback with no matching state', () => {
    const states = new StateStore();
    states.create('web', 'https://muse.example/auth/callback', {clientState: CLIENT_STATE, silent: false});

    expect(states.consume('a-state-we-never-issued')).toBeNull();
  });

  it('rejects a state that has already been used', () => {
    const states = new StateStore();
    const state = states.create('web', 'https://muse.example/auth/callback', {clientState: CLIENT_STATE, silent: false});

    expect(states.consume(state)).not.toBeNull();
    // Replaying the same callback must not produce a second session.
    expect(states.consume(state)).toBeNull();
  });

  it('rejects a state past its TTL', () => {
    const states = new StateStore();
    const start = 1_000_000;
    const state = states.create(
      'web',
      'https://muse.example/auth/callback',
      {clientState: CLIENT_STATE, silent: false},
      start,
    );

    expect(states.consume(state, start + STATE_TTL_MS + 1)).toBeNull();
  });

  it('accepts a state inside its TTL', () => {
    const states = new StateStore();
    const start = 1_000_000;
    const state = states.create(
      'desktop',
      'https://muse.example/auth/callback/desktop',
      {clientState: CLIENT_STATE, silent: true},
      start,
    );

    expect(states.consume(state, start + STATE_TTL_MS - 1)).toMatchObject({
      mode: 'desktop',
      clientState: CLIENT_STATE,
      silent: true,
    });
  });

  it('issues a distinct, unguessable state per login', () => {
    const states = new StateStore();
    const issued = new Set(
      Array.from({length: 50}, () => (
        states.create('web', 'https://muse.example/auth/callback', {clientState: CLIENT_STATE, silent: false})
      )),
    );

    expect(issued.size).toBe(50);
    for (const state of issued) {
      // 32 random bytes, base64url.
      expect(state.length).toBeGreaterThanOrEqual(43);
    }
  });

  it('expires pending states rather than growing without bound', () => {
    const states = new StateStore();
    const start = 1_000_000;
    const first = states.create(
      'web',
      'https://muse.example/auth/callback',
      {clientState: CLIENT_STATE, silent: false},
      start,
    );
    const second = states.create(
      'web',
      'https://muse.example/auth/callback',
      {clientState: CLIENT_STATE, silent: false},
      start,
    );
    expect(states.size).toBe(2);

    // A later create sweeps out everything that has aged out.
    const fresh = states.create(
      'web',
      'https://muse.example/auth/callback',
      {clientState: CLIENT_STATE, silent: false},
      start + STATE_TTL_MS + 1,
    );

    expect(states.size).toBe(1);
    expect(states.consume(first, start + STATE_TTL_MS + 2)).toBeNull();
    expect(states.consume(second, start + STATE_TTL_MS + 2)).toBeNull();
    expect(states.consume(fresh, start + STATE_TTL_MS + 2)).not.toBeNull();
  });

  it('refuses to start more logins than the pending cap allows', () => {
    const states = new StateStore();

    expect(() => {
      for (let i = 0; i < 1_000; i++) {
        states.create('web', 'https://muse.example/auth/callback', {clientState: CLIENT_STATE, silent: false});
      }
    }).toThrow(OAuthError);
  });
});

describe('OAuth authorize URL', () => {
  it('requests only identify and guilds', () => {
    const {url} = makeOAuth().buildAuthorizeUrl('web', CLIENT_STATE, false);
    const scopes = new URL(url).searchParams.get('scope')!.split(' ');

    expect(scopes).toEqual([...OAUTH_SCOPES]);
    expect(scopes).not.toContain('guilds.members.read');
    expect(scopes).not.toContain('email');
  });

  it('never puts the client secret in the authorize URL', () => {
    const {url} = makeOAuth().buildAuthorizeUrl('web', CLIENT_STATE, false);

    expect(url).not.toContain('super-secret');
    expect(new URL(url).searchParams.get('client_id')).toBe('client-id');
  });

  it('keeps the Discord state distinct from the client callback state', () => {
    const oauth = makeOAuth();
    const {url, state} = oauth.buildAuthorizeUrl('web', CLIENT_STATE, false);

    expect(state).not.toBe(CLIENT_STATE);
    expect(new URL(url).searchParams.get('state')).toBe(state);
    expect(oauth.states.consume(state)).toMatchObject({clientState: CLIENT_STATE});
  });

  it('uses consent for interactive login and none only for an explicit silent login', () => {
    const interactive = makeOAuth().buildAuthorizeUrl('web', CLIENT_STATE, false);
    const silent = makeOAuth().buildAuthorizeUrl('web', CLIENT_STATE, true);

    expect(new URL(interactive.url).searchParams.get('prompt')).toBe('consent');
    expect(new URL(silent.url).searchParams.get('prompt')).toBe('none');
  });

  it('uses a distinct registered redirect URI per mode', () => {
    const oauth = makeOAuth();

    expect(oauth.redirectUri('web')).toBe('https://muse.example/auth/callback');
    expect(oauth.redirectUri('desktop')).toBe('https://muse.example/auth/callback/desktop');
  });

  it('rejects an unrecognised mode rather than defaulting to one', () => {
    expect(() => parseRedirectMode(new URL('https://muse.example/auth/login?mode=sideways')))
      .toThrow(OAuthError);
    expect(parseRedirectMode(new URL('https://muse.example/auth/login'))).toBe('web');
  });
});

describe('OAuth token exchange', () => {
  it('sends the secret in the Authorization header, never in the query string', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({access_token: 'discord-token'}))
      .mockResolvedValueOnce(jsonResponse({id: '1', username: 'alice', global_name: 'Alice', avatar: 'hash'}))
      .mockResolvedValueOnce(jsonResponse([{id: 'guild-1', name: 'G'}]));

    await makeOAuth(fetchImpl as unknown as FetchLike)
      .exchange('the-code', 'https://muse.example/auth/callback');

    const [tokenUrl, tokenInit] = fetchImpl.mock.calls[0] as [string, {headers: Record<string, string>; body: string}];
    expect(tokenUrl).not.toContain('super-secret');
    expect(tokenInit.body).not.toContain('super-secret');
    expect(tokenInit.headers.authorization).toBe(
      `Basic ${Buffer.from('client-id:super-secret').toString('base64')}`,
    );
  });

  it('returns the profile and guild list, and never the Discord token', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({access_token: 'discord-token'}))
      .mockResolvedValueOnce(jsonResponse({id: '99', username: 'alice', global_name: 'Alice', avatar: 'abc'}))
      .mockResolvedValueOnce(jsonResponse([{id: 'guild-1', name: 'G'}, {id: 'guild-2', name: 'H'}]));

    const result = await makeOAuth(fetchImpl as unknown as FetchLike)
      .exchange('the-code', 'https://muse.example/auth/callback');

    expect(result).toEqual({
      user: {
        userId: '99',
        displayName: 'Alice',
        avatarUrl: 'https://cdn.discordapp.com/avatars/99/abc.png',
      },
      guildIds: new Set(['guild-1', 'guild-2']),
    });
    expect(JSON.stringify(result)).not.toContain('discord-token');
  });

  it('falls back to the username when there is no global name', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({access_token: 'discord-token'}))
      .mockResolvedValueOnce(jsonResponse({id: '99', username: 'legacyname', global_name: null, avatar: null}))
      .mockResolvedValueOnce(jsonResponse([]));

    const {user} = await makeOAuth(fetchImpl as unknown as FetchLike)
      .exchange('code', 'https://muse.example/auth/callback');

    expect(user).toMatchObject({displayName: 'legacyname', avatarUrl: null});
  });

  it('does not leak Discord\'s error body when the code is rejected', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({error: 'invalid_grant', request_body: 'super-secret'}, false, 400),
    );

    const error = await makeOAuth(fetchImpl as unknown as FetchLike)
      .exchange('bad-code', 'https://muse.example/auth/callback')
      .catch((error: unknown) => error) as OAuthError;

    expect(error).toBeInstanceOf(OAuthError);
    expect(error.message).toBe('Discord rejected the authorization code');
    expect(error.message).not.toContain('super-secret');
  });
});

describe('OAuth success redirect', () => {
  it('puts the token in the fragment for web, so it stays out of server logs', () => {
    const location = makeOAuth().buildSuccessRedirect('https://app.example/done', 'web', {access_token: 'abc'});

    expect(location).toBe('https://app.example/done#access_token=abc');
    expect(new URL(location).search).toBe('');
  });

  it('puts the token in the query for desktop, which cannot read a fragment', () => {
    const location = makeOAuth().buildSuccessRedirect('http://127.0.0.1:53682/callback', 'desktop', {access_token: 'abc'});

    expect(location).toBe('http://127.0.0.1:53682/callback?access_token=abc');
  });

  it('appends to a desktop target that already has a query', () => {
    const location = makeOAuth().buildSuccessRedirect('myapp://auth?source=login', 'desktop', {access_token: 'abc'});

    expect(location).toBe('myapp://auth?source=login&access_token=abc');
  });
});

describe('sessions', () => {
  const makeStore = () => new SessionStore({ttlSeconds: 3_600, refreshTtlSeconds: 2_592_000});

  it('issues a token that verifies back to the user', async () => {
    const store = makeStore();
    const {accessToken} = await store.issue(ALICE);

    await expect(store.verify(accessToken)).resolves.toMatchObject({user: ALICE});
  });

  it('stores only the hash, never the token itself', async () => {
    const store = makeStore();
    const {accessToken, refreshToken} = await store.issue(ALICE);

    const stored = JSON.stringify([...db.sessions.values()]);
    expect(stored).not.toContain(accessToken.split('.')[1]);
    expect(stored).not.toContain(refreshToken.split('.')[1]);
  });

  it('stores no email', async () => {
    const store = makeStore();
    await store.issue(ALICE);

    for (const row of db.sessions.values()) {
      expect(Object.keys(row)).not.toContain('email');
    }
  });

  it('rejects a malformed token', async () => {
    const store = makeStore();

    await expect(store.verify('no-separator')).resolves.toBeNull();
    await expect(store.verify('')).resolves.toBeNull();
    await expect(store.verify('.leading')).resolves.toBeNull();
    await expect(store.verify('trailing.')).resolves.toBeNull();
  });

  it('rejects a token with the right ID but the wrong secret', async () => {
    const store = makeStore();
    const {accessToken} = await store.issue(ALICE);
    const [id] = accessToken.split('.');

    await expect(store.verify(`${id}.wrong-secret-half`)).resolves.toBeNull();
  });

  it('rejects an expired token', async () => {
    const store = makeStore();
    const {accessToken, expiresAt} = await store.issue(ALICE);

    await expect(store.verify(accessToken, new Date(expiresAt.getTime() + 1))).resolves.toBeNull();
  });

  it('rejects a revoked token immediately', async () => {
    const store = makeStore();
    const {accessToken} = await store.issue(ALICE);

    await store.revoke(accessToken.split('.')[0]);

    await expect(store.verify(accessToken)).resolves.toBeNull();
  });

  it('does not accept a refresh token as an access token', async () => {
    const store = makeStore();
    const {refreshToken} = await store.issue(ALICE);

    await expect(store.verify(refreshToken)).resolves.toBeNull();
  });

  it('rotates both tokens on refresh and kills the old pair', async () => {
    const store = makeStore();
    const first = await store.issue(ALICE);

    const second = await store.refresh(first.refreshToken);

    expect(second).not.toBeNull();
    expect(second!.accessToken).not.toBe(first.accessToken);
    expect(second!.refreshToken).not.toBe(first.refreshToken);
    await expect(store.verify(first.accessToken)).resolves.toBeNull();
    await expect(store.verify(second!.accessToken)).resolves.toMatchObject({user: ALICE});
    // A replayed refresh token is refused, so a stolen one cannot be used twice.
    await expect(store.refresh(first.refreshToken)).resolves.toBeNull();
  });

  it('allows only one winner when the same refresh token is used concurrently', async () => {
    const store = makeStore();
    const first = await store.issue(ALICE);

    const results = await Promise.all([
      store.refresh(first.refreshToken),
      store.refresh(first.refreshToken),
    ]);

    expect(results.filter(result => result !== null)).toHaveLength(1);
  });

  it('never extends the refresh window past the original deadline', async () => {
    const store = makeStore();
    const first = await store.issue(ALICE);

    const second = await store.refresh(first.refreshToken);

    expect(second!.refreshExpiresAt.getTime()).toBeLessThanOrEqual(first.refreshExpiresAt.getTime());
  });

  it('refuses to refresh a revoked session', async () => {
    const store = makeStore();
    const {refreshToken, accessToken} = await store.issue(ALICE);
    await store.revoke(accessToken.split('.')[0]);

    await expect(store.refresh(refreshToken)).resolves.toBeNull();
  });

  it('revokes every session a user holds', async () => {
    const store = makeStore();
    const first = await store.issue(ALICE);
    const second = await store.issue(ALICE);

    await expect(store.revokeAllForUser(ALICE.userId)).resolves.toBe(2);
    await expect(store.verify(first.accessToken)).resolves.toBeNull();
    await expect(store.verify(second.accessToken)).resolves.toBeNull();
  });

  it('reports liveness by ID for already-open sockets', async () => {
    const store = makeStore();
    const {accessToken} = await store.issue(ALICE);
    const [id] = accessToken.split('.');

    await expect(store.isActive(id)).resolves.toBe(true);
    await store.revoke(id);
    await expect(store.isActive(id)).resolves.toBe(false);
  });

  it('prunes sessions past their refresh deadline', async () => {
    const store = makeStore();
    const {refreshExpiresAt} = await store.issue(ALICE);

    await expect(store.pruneExpired(new Date(refreshExpiresAt.getTime() + 1))).resolves.toBe(1);
    expect(db.sessions.size).toBe(0);
  });
});

describe('member resolution', () => {
  it('uses the cache without a REST call when the member is already there', async () => {
    const guild = makeFakeGuild({id: 'g', name: 'G', members: [{userId: ALICE.userId, cached: true}]});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await expect(resolver.resolve('g', ALICE.userId)).resolves.not.toBeNull();
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  it('falls back to a fetch when the cache has not seen them', async () => {
    // The normal case without the GuildMembers intent: a real member who has not been
    // in voice or run a command since the bot started.
    const guild = makeFakeGuild({id: 'g', name: 'G', members: [{userId: ALICE.userId, cached: false}]});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    const resolved = await resolver.resolve('g', ALICE.userId);

    expect(resolved).not.toBeNull();
    expect(guild.members.fetch).toHaveBeenCalledOnce();
  });

  it('reports a genuine non-member as null', async () => {
    const guild = makeFakeGuild({id: 'g', name: 'G', members: []});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await expect(resolver.resolve('g', ALICE.userId)).resolves.toBeNull();
  });

  it('memoizes a hit so a burst of commands is one REST call', async () => {
    const guild = makeFakeGuild({id: 'g', name: 'G', members: [{userId: ALICE.userId, cached: false}]});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await Promise.all([
      resolver.resolve('g', ALICE.userId, 1_000),
      resolver.resolve('g', ALICE.userId, 1_000),
    ]);
    await resolver.resolve('g', ALICE.userId, 1_000);

    expect(guild.members.fetch).toHaveBeenCalledOnce();
  });

  it('memoizes a miss so an outsider cannot spray REST calls at Discord', async () => {
    const guild = makeFakeGuild({id: 'g', name: 'G', members: []});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await resolver.resolve('g', ALICE.userId, 1_000);
    await resolver.resolve('g', ALICE.userId, 1_000);

    expect(guild.members.fetch).toHaveBeenCalledOnce();
  });

  it('retries a miss once the shorter negative memo expires', async () => {
    // A hit warms discord.js's own cache, so a miss is where a repeat lookup is
    // actually observable.
    const guild = makeFakeGuild({id: 'g', name: 'G', members: []});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await resolver.resolve('g', ALICE.userId, 1_000);
    await resolver.resolve('g', ALICE.userId, 1_000 + MEMBER_MISS_TTL_MS + 1);

    expect(guild.members.fetch).toHaveBeenCalledTimes(2);
  });

  it('picks up a role change once the memo expires', async () => {
    const member = {userId: ALICE.userId, cached: true, roleIds: ['listener']};
    const guild = makeFakeGuild({
      id: 'g',
      name: 'G',
      members: [member],
    });
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    const before = await resolver.resolve('g', ALICE.userId, 1_000);
    expect([...before!.roleIds]).toEqual(['listener']);

    // Someone hands them the DJ role in Discord.
    member.roleIds.push('dj');

    // Still stale inside the window — this is the documented staleness cost.
    const during = await resolver.resolve('g', ALICE.userId, 1_000);
    expect([...during!.roleIds]).toEqual(['listener']);

    const after = await resolver.resolve('g', ALICE.userId, 1_000 + MEMBER_CACHE_TTL_MS + 1);
    expect([...after!.roleIds]).toEqual(['listener', 'dj']);
    expect(guild.members.fetch).toHaveBeenCalledWith({user: ALICE.userId, force: true});
  });

  it('stops trusting a cached member removed after the memo expires', async () => {
    const member = {userId: ALICE.userId, cached: true, isMember: true};
    const guild = makeFakeGuild({id: 'g', name: 'G', members: [member]});
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await expect(resolver.resolve('g', ALICE.userId, 1_000)).resolves.not.toBeNull();
    member.isMember = false;

    await expect(resolver.resolve('g', ALICE.userId, 1_000 + MEMBER_CACHE_TTL_MS + 1))
      .resolves.toBeNull();
    expect(guild.members.cache.has(ALICE.userId)).toBe(false);
  });

  it('drops a memoized entry on demand', async () => {
    const guild = makeFakeGuild({
      id: 'g',
      name: 'G',
      members: [{userId: ALICE.userId, cached: true, roleIds: ['listener']}],
    });
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await resolver.resolve('g', ALICE.userId, 1_000);
    guild.members.cache.get(ALICE.userId)!.roles.cache.set('dj', {id: 'dj'});
    resolver.invalidate('g', ALICE.userId);

    const after = await resolver.resolve('g', ALICE.userId, 1_000);
    expect([...after!.roleIds]).toEqual(['listener', 'dj']);
  });

  it('drops every entry for a guild at once', async () => {
    const guild = makeFakeGuild({
      id: 'g',
      name: 'G',
      members: [{userId: ALICE.userId, cached: true, roleIds: ['listener']}],
    });
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    await resolver.resolve('g', ALICE.userId, 1_000);
    guild.members.cache.get(ALICE.userId)!.roles.cache.set('dj', {id: 'dj'});
    resolver.invalidateGuild('g');

    const after = await resolver.resolve('g', ALICE.userId, 1_000);
    expect([...after!.roleIds]).toEqual(['listener', 'dj']);
  });

  it('surfaces a transport failure rather than reporting everyone as a non-member', async () => {
    const guild = makeFakeGuild({id: 'g', name: 'G', members: []});
    guild.members.fetch.mockRejectedValueOnce(new Error('gateway timeout'));
    const resolver = new MemberResolver(makeFakeClient([guild]) as never);

    // A Discord outage must not read as "this user was removed from the guild".
    await expect(resolver.resolve('g', ALICE.userId)).rejects.toThrow('gateway timeout');
  });

  it('reports null for a guild the bot is not in', async () => {
    const resolver = new MemberResolver(makeFakeClient([]) as never);

    await expect(resolver.resolve('nope', ALICE.userId)).resolves.toBeNull();
  });
});

describe('capabilities', () => {
  const resolvedMember = (roleIds: string[], isGuildManager = false) => ({
    member: {} as never,
    roleIds: new Set(roleIds),
    isGuildManager,
  });

  it('gives a fresh guild the documented defaults with no rows at all', async () => {
    const capabilities = await new CapabilityResolver().forMember('brand-new', resolvedMember([]));

    expect(capabilities).toEqual({granted: ['add', 'removeOwn'], isGuildManager: false});
  });

  it('gives a Manage Server member everything', async () => {
    const capabilities = await new CapabilityResolver().forMember('g', resolvedMember([], true));

    expect(capabilities.granted).toEqual([...CAPABILITIES]);
    expect(capabilities.isGuildManager).toBe(true);
  });

  it('unions grants across every role the member holds', async () => {
    db.grant('g', 'dj', 'skip');
    db.grant('g', 'mod', 'clear');
    db.grant('g', 'unrelated', 'volume');

    const capabilities = await new CapabilityResolver().forMember('g', resolvedMember(['dj', 'mod']));

    expect(capabilities.granted).toEqual(['add', 'removeOwn', 'skip', 'clear']);
  });

  it('ignores a stored capability this build does not recognise', async () => {
    db.grant('g', 'dj', 'teleport');
    db.grant('g', 'dj', 'skip');

    const capabilities = await new CapabilityResolver().forMember('g', resolvedMember(['dj']));

    // A downgrade must not lock a guild out over a row it cannot parse.
    expect(capabilities.granted).toEqual(['add', 'removeOwn', 'skip']);
  });

  it('emits capabilities in a stable order regardless of grant order', async () => {
    db.grant('g', 'a', 'volume');
    db.grant('g', 'b', 'skip');

    const first = await new CapabilityResolver().forMember('g', resolvedMember(['a', 'b']));
    const second = await new CapabilityResolver().forMember('g', resolvedMember(['b', 'a']));

    expect(first.granted).toEqual(second.granted);
  });

  it('memoizes grants rather than hitting the database per command', async () => {
    const findMany = vi.spyOn(db.prisma.guildRoleCapability, 'findMany');
    const resolver = new CapabilityResolver();

    await resolver.forMember('g', resolvedMember(['dj']), 1_000);
    await resolver.forMember('g', resolvedMember(['dj']), 1_000);
    await resolver.forMember('g', resolvedMember(['other']), 1_000);

    expect(findMany).toHaveBeenCalledOnce();
    findMany.mockRestore();
  });

  it('re-reads after the guild is invalidated', async () => {
    const findMany = vi.spyOn(db.prisma.guildRoleCapability, 'findMany');
    const resolver = new CapabilityResolver();

    await resolver.forMember('g', resolvedMember(['dj']), 1_000);
    resolver.invalidateGuild('g');
    await resolver.forMember('g', resolvedMember(['dj']), 1_000);

    expect(findMany).toHaveBeenCalledTimes(2);
    findMany.mockRestore();
  });

  it('maps every command action to a capability', () => {
    const actions: Array<ClientCommand['action']> = [
      'play', 'pause', 'skip', 'back', 'seek', 'seekForward', 'replay', 'add',
      'clear', 'remove', 'move', 'shuffle', 'setVolume', 'setLoop', 'disconnect', 'stop',
    ];

    // A command with no mapping would fall through the capability check entirely.
    for (const action of actions) {
      expect(CAPABILITIES).toContain(CAPABILITY_FOR_ACTION[action]);
    }

    expect(Object.keys(CAPABILITY_FOR_ACTION).sort()).toEqual([...actions].sort());
  });
});
