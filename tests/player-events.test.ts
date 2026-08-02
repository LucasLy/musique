import {Readable} from 'node:stream';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const dependencyMocks = vi.hoisted(() => ({
  createAudioPlayer: vi.fn(),
  createAudioResource: vi.fn(),
  entersState: vi.fn(),
  getGuildSettings: vi.fn(),
  joinVoiceChannel: vi.fn(),
}));

vi.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: {Idle: 'idle'},
  VoiceConnectionDisconnectReason: {WebSocketClose: 'websocket-close'},
  VoiceConnectionStatus: {
    Connecting: 'connecting',
    Disconnected: 'disconnected',
    Ready: 'ready',
    Signalling: 'signalling',
  },
  StreamType: {WebmOpus: 'webm-opus'},
  createAudioPlayer: dependencyMocks.createAudioPlayer,
  createAudioResource: dependencyMocks.createAudioResource,
  entersState: dependencyMocks.entersState,
  joinVoiceChannel: dependencyMocks.joinVoiceChannel,
}));

vi.mock('../src/services/file-cache.js', () => ({
  default: class {},
}));

vi.mock('../src/utils/get-guild-settings.js', () => ({
  getGuildSettings: dependencyMocks.getGuildSettings,
}));

vi.mock('../src/utils/build-embed.js', () => ({
  buildPlayingMessageEmbed: vi.fn(() => ({title: 'playing'})),
}));

import Player, {MediaSource, QueuedSong, STATUS} from '../src/services/player.js';

const GUILD_ID = 'guild-id';

const makeSong = (title: string, overrides: Partial<QueuedSong> = {}): QueuedSong => ({
  title,
  artist: 'Artist',
  url: title.toLowerCase().replaceAll(' ', '-'),
  length: 100,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: MediaSource.Youtube,
  addedInChannelId: 'text-channel-id',
  requestedBy: 'requester-id',
  requestSource: 'discord',
  ...overrides,
});

const makeAudioPlayer = () => ({
  listeners: vi.fn(() => []),
  on: vi.fn(),
  pause: vi.fn(),
  play: vi.fn(),
  stop: vi.fn(),
  unpause: vi.fn(),
});

const makeVoiceConnection = () => ({
  destroy: vi.fn(),
  on: vi.fn(),
  receiver: {speaking: {on: vi.fn()}},
  rejoin: vi.fn(),
  rejoinAttempts: 0,
  state: {status: 'ready'},
  subscribe: vi.fn(),
});

const makeReadyPlayer = () => {
  const player = new Player({} as never, GUILD_ID);
  const voiceConnection = makeVoiceConnection();
  const getStream = vi.fn().mockResolvedValue(Readable.from([]));

  player.voiceConnection = voiceConnection as never;
  Object.assign(player, {getStream});

  return {getStream, player, voiceConnection};
};

/** Records every emission so ordering and duplication are both observable. */
const recordEvents = (player: Player) => {
  const events: Array<{event: string; args: unknown[]}> = [];

  const record = (event: string) => (...args: unknown[]) => {
    events.push({event, args});
  };

  player.on('statusChange', record('statusChange') as never);
  player.on('trackChange', record('trackChange') as never);
  player.on('queueChange', record('queueChange') as never);
  player.on('seek', record('seek') as never);
  player.on('volumeChange', record('volumeChange') as never);
  player.on('duckingChange', record('duckingChange') as never);
  player.on('loopChange', record('loopChange') as never);
  player.on('connectionChange', record('connectionChange') as never);

  return {
    events,
    names: () => events.map(({event}) => event),
    of: (event: string) => events.filter(entry => entry.event === event),
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-01T00:00:00.000Z'));
  dependencyMocks.createAudioPlayer.mockImplementation(() => makeAudioPlayer());
  dependencyMocks.createAudioResource.mockImplementation(() => ({volume: {setVolume: vi.fn()}}));
  dependencyMocks.entersState.mockResolvedValue(undefined);
  dependencyMocks.getGuildSettings.mockResolvedValue({
    secondsToWaitAfterQueueEmpties: 0,
    autoAnnounceNextSong: false,
    defaultVolume: 100,
    turnDownVolumeWhenPeopleSpeak: false,
    turnDownVolumeWhenPeopleSpeakTarget: 20,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('player state events', () => {
  it('emits statusChange with both old and new status when playback starts', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    const recorded = recordEvents(player);

    await player.play();

    expect(recorded.of('statusChange')).toEqual([
      {event: 'statusChange', args: [STATUS.PAUSED, STATUS.PLAYING]},
    ]);
  });

  it('does not emit statusChange when the status does not actually change', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const recorded = recordEvents(player);

    // Already playing; the resume branch re-enters but lands on the same status.
    await player.play();

    expect(recorded.of('statusChange')).toEqual([]);
  });

  it('emits queueChange for every kind of queue mutation', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    await player.play();
    const recorded = recordEvents(player);

    player.add(makeSong('Third'));
    player.shuffle();
    player.move(1, 2);
    player.removeFromQueue(1, 1);
    player.clear();

    expect(recorded.of('queueChange').map(({args}) => args[0])).toEqual([
      'add',
      'shuffle',
      'move',
      'remove',
      'clear',
    ]);
  });

  it('reports why the track changed', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    await player.play();
    const recorded = recordEvents(player);

    await player.forward(1);
    await player.back();

    expect(recorded.of('trackChange').map(({args}) => args[0])).toEqual(['advance', 'back']);
  });

  it('distinguishes automatic advancement from a manual skip', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    await player.play();
    const recorded = recordEvents(player);

    await player.forward(1, 'auto-advance');

    expect(recorded.of('trackChange').map(({args}) => args[0])).toEqual(['auto-advance']);
  });

  it('emits loopChange when a command assigns the loop flags', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const recorded = recordEvents(player);

    // Exactly what /loop does.
    player.loopCurrentSong = !player.loopCurrentSong;

    expect(recorded.of('loopChange')).toEqual([
      {event: 'loopChange', args: [true, false]},
    ]);
    expect(player.loopCurrentSong).toBe(true);
  });

  it('does not emit loopChange when the flag is reassigned to its current value', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const recorded = recordEvents(player);

    player.loopCurrentQueue = false;

    expect(recorded.of('loopChange')).toEqual([]);
  });

  it('emits volumeChange for user volume but not for ducking', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const recorded = recordEvents(player);

    player.setVolume(42);

    expect(recorded.of('volumeChange')).toEqual([{event: 'volumeChange', args: [42]}]);
    expect(recorded.of('duckingChange')).toEqual([]);
  });

  it('emits duckingChange only when ducking flips, not on every speaker', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    Object.assign(player, {currentChannel: {id: 'voice-channel'}});
    const speakers = new Map([['voice-channel', new Set<string>()]]);
    Object.assign(player, {channelToSpeakingUsers: speakers});
    const recorded = recordEvents(player);

    speakers.get('voice-channel')!.add('user-a');
    player.suppressVoiceWhenPeopleAreSpeaking(20);
    speakers.get('voice-channel')!.add('user-b');
    player.suppressVoiceWhenPeopleAreSpeaking(20);
    speakers.get('voice-channel')!.delete('user-a');
    player.suppressVoiceWhenPeopleAreSpeaking(20);
    speakers.get('voice-channel')!.delete('user-b');
    player.suppressVoiceWhenPeopleAreSpeaking(20);

    expect(recorded.of('duckingChange').map(({args}) => args[0])).toEqual([true, false]);
  });

  it('emits connectionChange on disconnect', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const recorded = recordEvents(player);

    player.disconnect();

    expect(recorded.of('connectionChange')).toEqual([
      {event: 'connectionChange', args: [false]},
    ]);
  });

  it('does not have an error event, which would crash the bot when unhandled', () => {
    const {player} = makeReadyPlayer();

    // EventEmitter throws when an 'error' event is emitted with no listener, so the
    // player must never name an event that way.
    expect(player.eventNames()).not.toContain('error');
  });
});

describe('playback anchor', () => {
  it('anchors to the moment playback starts', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));

    await player.play();

    expect(player.getPlaybackAnchor()).toEqual({
      trackStartedAt: Date.now(),
      pausedAt: null,
    });
  });

  it('keeps the same anchor as playback continues', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const first = player.getPlaybackAnchor();

    await vi.advanceTimersByTimeAsync(5_000);

    // A client interpolating from this must not see the anchor drift, or its progress
    // bar jumps on every broadcast.
    expect(player.getPlaybackAnchor()).toEqual(first);
  });

  it('freezes position by recording when it paused', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();
    const startedAt = player.getPlaybackAnchor().trackStartedAt;

    await vi.advanceTimersByTimeAsync(3_000);
    player.pause();

    const anchor = player.getPlaybackAnchor();
    expect(anchor.trackStartedAt).toBe(startedAt);
    expect(anchor.pausedAt).toBe(Date.now());
    // Position stays at 3s no matter how long it sits paused.
    expect(anchor.pausedAt! - anchor.trackStartedAt!).toBe(3_000);
  });

  it('slides the anchor forward by the paused duration on resume', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();

    await vi.advanceTimersByTimeAsync(3_000);
    player.pause();
    await vi.advanceTimersByTimeAsync(10_000);
    await player.play();

    const {trackStartedAt, pausedAt} = player.getPlaybackAnchor();
    expect(pausedAt).toBeNull();
    // Still 3s in, despite 13s of wall clock having passed.
    expect(Date.now() - trackStartedAt!).toBe(3_000);
  });

  it('rebases the anchor on seek', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    await player.play();

    await player.seek(42);

    const {trackStartedAt} = player.getPlaybackAnchor();
    expect(Date.now() - trackStartedAt!).toBe(42_000);
  });

  it('clears the anchor when the queue finishes', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('Only'));
    await player.play();

    await (player as unknown as {finishQueue(): Promise<void>}).finishQueue();

    expect(player.getPlaybackAnchor()).toEqual({trackStartedAt: null, pausedAt: null});
    expect(player.status).toBe(STATUS.IDLE);
  });
});

describe('track list projection', () => {
  it('exposes the full array and cursor, while getQueue stays upcoming-only', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeSong('First'));
    player.add(makeSong('Second'));
    player.add(makeSong('Third'));
    await player.play();
    await player.forward(1);

    expect(player.getTracks().map(track => track.title)).toEqual(['First', 'Second', 'Third']);
    expect(player.getCurrentIndex()).toBe(1);
    // The Discord-facing meaning: upcoming only.
    expect(player.getQueue().map(track => track.title)).toEqual(['Third']);
    expect(player.getTracks().slice(player.getCurrentIndex() + 1)).toEqual(player.getQueue());
  });

  it('reports a cursor of -1 when nothing is loaded', () => {
    const {player} = makeReadyPlayer();

    expect(player.getCurrentIndex()).toBe(-1);
    expect(player.getTracks()).toEqual([]);
  });
});
