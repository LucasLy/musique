import {ChannelType, Client, Guild, VoiceChannel} from 'discord.js';
import PlayerManager from '../managers/player.js';
import AddQueryToQueue from '../services/add-query-to-queue.js';
import Player, {QueuedSong, STATUS} from '../services/player.js';
import CapabilityResolver, {CAPABILITY_FOR_ACTION} from './auth/capabilities.js';
import MemberResolver, {ResolvedMember} from './auth/member-resolver.js';
import {
  AuthenticatedUser,
  Capability,
  ClientCommand,
  GuildCapabilities,
  LoopMode,
} from './protocol.js';
import {listVoiceChannels} from './serialize.js';

/**
 * Thrown when a command needs the bot to join a voice channel but the client did not say
 * which one and there is no existing connection to reuse. Carries the options so the
 * client can render a picker; the server never guesses a channel.
 */
export class VoiceChannelRequiredError extends Error {
  constructor(public readonly guild: Guild) {
    super('no voice channel specified');
    this.name = 'VoiceChannelRequiredError';
  }

  get voiceChannels() {
    return listVoiceChannels(this.guild);
  }
}

/**
 * The bot is not in that guild, it is not cached yet, or the caller is not a member of it.
 *
 * One error for all three on purpose. Telling an unauthorized caller "that guild exists,
 * you're just not in it" turns the API into a membership oracle for every guild the bot
 * is in.
 */
export class GuildUnavailableError extends Error {
  constructor(guildId: string) {
    super(`guild ${guildId} is not available to you`);
    this.name = 'GuildUnavailableError';
  }
}

/** The caller is a member of the guild but lacks the capability the command needs. */
export class ForbiddenError extends Error {
  constructor(readonly capability: Capability) {
    super(`you do not have permission to ${capability} in this server`);
    this.name = 'ForbiddenError';
  }
}

/** A referenced track ID is not in the queue — almost always a stale client view. */
export class UnknownTrackError extends Error {
  constructor(readonly trackIds: string[]) {
    super(trackIds.length === 1
      ? 'that track is no longer in the queue'
      : 'some of those tracks are no longer in the queue');
    this.name = 'UnknownTrackError';
  }
}

/**
 * A caller whose identity and guild membership have both been verified against Discord.
 *
 * Only produced by {@link ApiCommandHandler.authorizeGuild}. Holding one is proof the
 * checks ran — which is why every method that touches the player takes one.
 */
export interface AuthorizedCaller {
  user: AuthenticatedUser;
  guild: Guild;
  member: ResolvedMember;
  capabilities: GuildCapabilities;
}

export interface ApiCommandHandlerDeps {
  client: Client;
  playerManager: PlayerManager;
  addQueryToQueue: AddQueryToQueue;
  members: MemberResolver;
  capabilities: CapabilityResolver;
}

export default class ApiCommandHandler {
  private readonly client: Client;
  private readonly playerManager: PlayerManager;
  private readonly addQueryToQueue: AddQueryToQueue;
  private readonly members: MemberResolver;
  private readonly capabilities: CapabilityResolver;

  constructor(deps: ApiCommandHandlerDeps) {
    this.client = deps.client;
    this.playerManager = deps.playerManager;
    this.addQueryToQueue = deps.addQueryToQueue;
    this.members = deps.members;
    this.capabilities = deps.capabilities;
  }

  /**
   * The single authorization choke point. Every command from the app passes through here,
   * and nothing below it re-checks anything, because everything below it requires an
   * {@link AuthorizedCaller} that only this method can mint.
   *
   * Three things happen, in order, and all of them consult Discord rather than the client:
   *
   *   1. the bot must actually be in the guild — this also stops an arbitrary string from
   *      reaching `PlayerManager.get()`, which lazily *creates* a player for anything
   *      handed to it;
   *   2. the caller must actually be a member of it, resolved per request;
   *   3. their roles, and therefore their capabilities, are resolved from that membership.
   *
   * Nothing the client sends about who it is or what it may do is read at any point.
   */
  async authorizeGuild(user: AuthenticatedUser, guildId: string): Promise<AuthorizedCaller> {
    const guild = this.client.guilds.cache.get(guildId);

    if (!guild) {
      throw new GuildUnavailableError(guildId);
    }

    const member = await this.members.resolve(guildId, user.userId);

    if (!member) {
      throw new GuildUnavailableError(guildId);
    }

    const capabilities = await this.capabilities.forMember(guildId, member);

    return {user, guild, member, capabilities};
  }

  /** Guilds the bot shares with this user, in the order discord.js has them cached. */
  async listGuildsFor(user: AuthenticatedUser): Promise<Guild[]> {
    const guilds = [...this.client.guilds.cache.values()];
    const memberships = await Promise.all(guilds.map(async guild => {
      try {
        return await this.members.resolve(guild.id, user.userId);
      } catch {
        // A single guild failing to resolve must not blank out the whole list; the user
        // sees the guilds we could confirm, and the next reconnect retries the rest.
        return null;
      }
    }));

    return guilds.filter((_, index) => memberships[index] !== null);
  }

  getPlayer(guild: Guild): Player {
    return this.playerManager.get(guild.id);
  }

  /**
   * Authorizes and runs one command.
   *
   * The capability check happens before the player is touched at all, so a rejected
   * command has no side effects.
   */
  async execute(user: AuthenticatedUser, guildId: string, command: ClientCommand): Promise<void> {
    const caller = await this.authorizeGuild(user, guildId);
    return this.executeAuthorized(caller, command);
  }

  /**
   * Runs a command for an already-authorized caller.
   *
   * Split out so a caller resolved once (on the socket) is not re-resolved, but note it
   * still performs the capability check — `AuthorizedCaller` proves *membership*, not
   * permission to run this particular command.
   */
  async executeAuthorized(caller: AuthorizedCaller, command: ClientCommand): Promise<void> {
    const player = this.getPlayer(caller.guild);

    this.requireCapabilityFor(caller, player, command);

    switch (command.action) {
      case 'play':
        return this.play(caller.guild, player);
      case 'pause':
        this.pause(player);
        return;
      case 'skip':
        return this.skip(player, command.count ?? 1);
      case 'back':
        return this.back(player);
      case 'seek':
        return this.seek(player, command.positionSeconds);
      case 'seekForward':
        return this.seekForward(player, command.deltaSeconds);
      case 'replay':
        return this.replay(player);
      case 'add':
        return this.add(caller, command);
      case 'clear':
        player.clear();
        return;
      case 'remove':
        this.remove(player, command.trackIds);
        return;
      case 'move':
        this.move(player, command.trackId, command.toPosition);
        return;
      case 'shuffle':
        this.shuffle(player);
        return;
      case 'setVolume':
        this.setVolume(player, command.level);
        return;
      case 'setLoop':
        this.setLoop(player, command.mode);
        return;
      case 'disconnect':
        this.disconnect(player);
        return;
      case 'stop':
        this.stop(player);
        return;
      default: {
        const {action} = command as {action: string};
        throw new Error(`unknown command: ${action}`);
      }
    }
  }

  /**
   * Enforces the capability a command needs, including the two self-service exemptions
   * that no configuration can revoke: you may always skip the track you queued, and you
   * may always remove tracks you queued.
   */
  private requireCapabilityFor(caller: AuthorizedCaller, player: Player, command: ClientCommand): void {
    const required = CAPABILITY_FOR_ACTION[command.action];

    if (required === undefined) {
      const {action} = command as {action: string};
      throw new Error(`unknown command: ${action}`);
    }

    if (caller.capabilities.granted.includes(required)) {
      return;
    }

    if (command.action === 'skip' && this.isSelfSkip(caller, player, command.count ?? 1)) {
      return;
    }

    if (command.action === 'remove'
      && caller.capabilities.granted.includes('removeOwn')
      && this.isSelfRemove(caller, player, command.trackIds)) {
      return;
    }

    throw new ForbiddenError(required);
  }

  /**
   * True when the caller queued the track that is playing and is skipping just it.
   *
   * Restricted to a single track: skipping several at once would step over other people's
   * queued songs, which is exactly what the `skip` capability is there to gate.
   */
  private isSelfSkip(caller: AuthorizedCaller, player: Player, count: number): boolean {
    if (count !== 1) {
      return false;
    }

    return player.getCurrent()?.requestedBy === caller.user.userId;
  }

  /** True when every track being removed was queued by the caller. */
  private isSelfRemove(caller: AuthorizedCaller, player: Player, trackIds: string[]): boolean {
    if (trackIds.length === 0) {
      return false;
    }

    return trackIds.every(id => player.findById(id)?.requestedBy === caller.user.userId);
  }

  private async play(guild: Guild, player: Player): Promise<void> {
    // /resume rejoins the requesting member's channel; an app caller may not be in one,
    // so we reuse the existing connection and otherwise refuse rather than guessing. The
    // player method invoked is the same one either way.
    if (player.status === STATUS.PLAYING) {
      throw new Error('already playing, give me a song name');
    }

    if (!player.getCurrent()) {
      throw new Error('nothing to play');
    }

    if (player.voiceConnection === null) {
      throw new VoiceChannelRequiredError(guild);
    }

    await player.play();
  }

  private pause(player: Player): void {
    if (player.status !== STATUS.PLAYING) {
      throw new Error('not currently playing');
    }

    player.pause();
  }

  private async skip(player: Player, count: number): Promise<void> {
    if (count < 1) {
      throw new Error('invalid number of songs to skip');
    }

    try {
      await player.forward(count);
    } catch {
      throw new Error('no song to skip to');
    }
  }

  private async back(player: Player): Promise<void> {
    try {
      await player.back();
    } catch {
      throw new Error('no song to go back to');
    }
  }

  private async seek(player: Player, positionSeconds: number): Promise<void> {
    const currentSong = this.requireCurrentSeekableSong(player);

    if (!Number.isFinite(positionSeconds) || positionSeconds < 0) {
      throw new Error('invalid seek value');
    }

    if (positionSeconds > currentSong.length) {
      throw new Error('can\'t seek past the end of the song');
    }

    await player.seek(positionSeconds);
  }

  private async seekForward(player: Player, deltaSeconds: number): Promise<void> {
    const currentSong = this.requireCurrentSeekableSong(player);

    if (!Number.isFinite(deltaSeconds) || deltaSeconds <= 0) {
      throw new Error('invalid seek value');
    }

    if (deltaSeconds + player.getPosition() > currentSong.length) {
      throw new Error('can\'t seek past the end of the song');
    }

    await player.forwardSeek(deltaSeconds);
  }

  private async replay(player: Player): Promise<void> {
    this.requireCurrentSeekableSong(player, 'can\'t replay a livestream');
    await player.seek(0);
  }

  private async add(caller: AuthorizedCaller, command: Extract<ClientCommand, {action: 'add'}>): Promise<void> {
    await this.addQueryToQueue.enqueue({
      guildId: caller.guild.id,
      query: command.query.trim(),
      addToFrontOfQueue: command.immediate ?? false,
      shuffleAdditions: command.shuffleAdditions ?? false,
      shouldSplitChapters: command.shouldSplitChapters ?? false,
      skipCurrentTrack: command.skipCurrentTrack ?? false,
      // The authenticated user, resolved server-side — never anything the client sent.
      // This is what makes "you may always skip your own track" meaningful.
      requestedBy: caller.user.userId,
      requestSource: 'app',
      addedInChannelId: null,
      resolveVoiceChannel: () => this.resolveVoiceChannel(caller.guild, command.voiceChannelId),
    });
  }

  /**
   * Removes tracks by ID.
   *
   * Addressing by ID rather than position is what makes this safe to issue from a client
   * whose view may be a few hundred milliseconds stale: if the queue moved underneath it,
   * the IDs still name the same songs, and an ID that has genuinely gone is an error
   * rather than a silent removal of whatever slid into that slot.
   */
  private remove(player: Player, trackIds: string[]): void {
    if (!Array.isArray(trackIds) || trackIds.length === 0) {
      throw new Error('no tracks specified');
    }

    const unknown = trackIds.filter(id => player.findIndexById(id) === -1);

    if (unknown.length > 0) {
      throw new UnknownTrackError(unknown);
    }

    const current = player.getCurrent();

    if (current && trackIds.includes(current.id)) {
      throw new Error('can\'t remove the currently playing track — skip it instead');
    }

    player.removeByIds(trackIds);
  }

  private move(player: Player, trackId: string, toPosition: number): void {
    if (!Number.isInteger(toPosition) || toPosition < 1) {
      throw new Error('position must be at least 1');
    }

    const index = player.findIndexById(trackId);

    if (index === -1) {
      throw new UnknownTrackError([trackId]);
    }

    const from = player.toQueuePosition(index);

    if (from < 1) {
      throw new Error('can\'t move the currently playing track');
    }

    if (toPosition > player.queueSize()) {
      throw new Error('position is outside the range of the queue');
    }

    player.moveById(trackId, toPosition);
  }

  private shuffle(player: Player): void {
    if (player.isQueueEmpty()) {
      throw new Error('not enough songs to shuffle');
    }

    player.shuffle();
  }

  private setVolume(player: Player, level: number): void {
    if (!Number.isInteger(level) || level < 0 || level > 100) {
      throw new Error('level must be between 0 and 100');
    }

    if (!player.getCurrent()) {
      throw new Error('nothing is playing');
    }

    player.setVolume(level);
  }

  private setLoop(player: Player, mode: LoopMode): void {
    if (player.status === STATUS.IDLE) {
      throw new Error('no song to loop!');
    }

    if (mode === 'tracks' && player.queueSize() < 1) {
      throw new Error('not enough songs to loop a queue!');
    }

    player.loopCurrentSong = mode === 'track';
    player.loopCurrentQueue = mode === 'tracks';
  }

  private disconnect(player: Player): void {
    if (!player.voiceConnection) {
      throw new Error('not connected');
    }

    player.disconnect();
  }

  private stop(player: Player): void {
    if (!player.voiceConnection) {
      throw new Error('not connected');
    }

    player.stop();
  }

  private requireCurrentSeekableSong(player: Player, liveMessage = 'can\'t seek in a livestream'): QueuedSong {
    const currentSong = player.getCurrent();

    if (!currentSong) {
      throw new Error('nothing is playing');
    }

    if (currentSong.isLive) {
      throw new Error(liveMessage);
    }

    return currentSong;
  }

  private resolveVoiceChannel(guild: Guild, voiceChannelId?: string): VoiceChannel {
    if (!voiceChannelId) {
      throw new VoiceChannelRequiredError(guild);
    }

    const channel = guild.channels.cache.get(voiceChannelId);

    if (!channel || channel.type !== ChannelType.GuildVoice) {
      throw new VoiceChannelRequiredError(guild);
    }

    return channel;
  }
}
