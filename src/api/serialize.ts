import {ChannelType, Guild, VoiceChannel} from 'discord.js';
import Player, {MediaSource, QueuedSong, STATUS} from '../services/player.js';
import {getSizeWithoutBots} from '../utils/channels.js';
import {
  GuildCapabilities,
  GuildState,
  LoopMode,
  PlaybackStatus,
  Track,
  TrackMediaSource,
  VoiceChannelSummary,
  VoiceLocation,
} from './protocol.js';

const STATUS_TO_PROTOCOL: Record<STATUS, PlaybackStatus> = {
  [STATUS.PLAYING]: 'playing',
  [STATUS.PAUSED]: 'paused',
  [STATUS.IDLE]: 'idle',
};

const MEDIA_SOURCE_TO_PROTOCOL: Record<MediaSource, TrackMediaSource> = {
  [MediaSource.Youtube]: 'youtube',
  [MediaSource.HLS]: 'hls',
};

export const serializeTrack = (song: QueuedSong): Track => ({
  id: song.id,
  title: song.title,
  artist: song.artist,
  url: song.url,
  mediaSource: MEDIA_SOURCE_TO_PROTOCOL[song.source],
  durationSeconds: song.length,
  offsetSeconds: song.offset,
  isLive: song.isLive,
  thumbnailUrl: song.thumbnailUrl,
  playlist: song.playlist,
  requestedBy: song.requestedBy,
  requestSource: song.requestSource,
  addedInChannelId: song.addedInChannelId,
});

export const getLoopMode = (player: Player): LoopMode => {
  if (player.loopCurrentSong) {
    return 'track';
  }

  return player.loopCurrentQueue ? 'tracks' : 'off';
};

/**
 * Builds a complete snapshot by reading the player. Nothing is cached: the player
 * remains the single source of truth and this is a projection of it.
 *
 * `capabilities` is the *recipient's*, which is why this cannot be serialized once and
 * broadcast — two clients watching the same guild get different payloads. The server
 * serializes per connection for exactly this reason.
 *
 * That field is advisory. It exists so a client can grey out a button rather than
 * offering an action that will be rejected, and the server re-derives and re-enforces
 * on every command regardless of what any client believes.
 */
export const serializeGuildState = (
  player: Player,
  guild: Pick<Guild, 'id' | 'name'>,
  capabilities: GuildCapabilities,
): GuildState => ({
  guildId: guild.id,
  guildName: guild.name,
  status: STATUS_TO_PROTOCOL[player.status],
  tracks: player.getTracks().map(track => serializeTrack(track)),
  currentIndex: player.getCurrentIndex(),
  anchor: player.getPlaybackAnchor(),
  effectiveVolume: player.getVolume(),
  requestedVolume: player.getRequestedVolume(),
  isDucking: player.isDucking(),
  loopMode: getLoopMode(player),
  isConnected: player.voiceConnection !== null,
  voiceChannelId: player.getVoiceChannelId(),
  capabilities,
});

export const listVoiceChannels = (guild: Guild): VoiceChannelSummary[] => guild.channels.cache
  .filter(channel => channel.type === ChannelType.GuildVoice)
  .map(channel => ({
    id: channel.id,
    name: channel.name,
    memberCount: getSizeWithoutBots(channel as VoiceChannel),
  }));

/**
 * Where a user is sitting in voice, searched across the guilds passed in.
 *
 * Reads `guild.voiceStates.cache`, which — unlike the member cache — genuinely is
 * complete: the `GuildVoiceStates` intent is enabled and Discord sends the full voice
 * state list with every `GUILD_CREATE`, so a miss here really does mean "not in voice".
 *
 * Discord allows a user in only one voice channel at a time, so the first hit wins.
 */
export const findVoiceLocation = (guilds: Iterable<Guild>, userId: string): VoiceLocation | null => {
  for (const guild of guilds) {
    const voiceState = guild.voiceStates.cache.get(userId);
    const channelId = voiceState?.channelId;

    if (!channelId) {
      continue;
    }

    return {
      guildId: guild.id,
      voiceChannelId: channelId,
      voiceChannelName: guild.channels.cache.get(channelId)?.name ?? 'unknown',
    };
  }

  return null;
};
