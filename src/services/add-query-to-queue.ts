import {ChatInputCommandInteraction, GuildMember, Snowflake, VoiceChannel} from 'discord.js';
import {inject, injectable} from 'inversify';
import shuffle from 'array-shuffle';
import {Setting} from '@prisma/client';
import {TYPES} from '../types.js';
import GetSongs from '../services/get-songs.js';
import Player, {MediaSource, RequestSource, SongMetadata, STATUS} from './player.js';
import PlayerManager from '../managers/player.js';
import {buildPlayingMessageEmbed} from '../utils/build-embed.js';
import {getMemberVoiceChannel, getMostPopularVoiceChannel} from '../utils/channels.js';
import {getGuildSettings} from '../utils/get-guild-settings.js';
import {SponsorBlock} from 'sponsorblock-api';
import Config from './config.js';
import KeyValueCacheProvider from './key-value-cache.js';
import {ONE_HOUR_IN_SECONDS} from '../utils/constants.js';

const isSameQueueEntry = (capturedId: number | null, currentId: number | null) => (
  capturedId !== null && capturedId === currentId
);

/**
 * A request to enqueue tracks, with no Discord interaction attached. Both the slash
 * command and the app API build one of these so there is a single implementation of
 * resolve -> add -> connect -> play -> skip.
 */
export interface EnqueueRequest {
  guildId: string;
  query: string;
  addToFrontOfQueue: boolean;
  shuffleAdditions: boolean;
  shouldSplitChapters: boolean;
  skipCurrentTrack: boolean;
  requestedBy: Snowflake;
  requestSource: RequestSource;
  addedInChannelId: Snowflake | null;
  /**
   * Resolved lazily, and only when the player is not already connected — callers with
   * no voice state can throw here rather than having a channel guessed for them.
   */
  resolveVoiceChannel: () => VoiceChannel | Promise<VoiceChannel>;
  /** Runs once guild settings are known, before the slow song lookup. */
  onSettingsResolved?: (settings: Setting) => Promise<void>;
  /** Runs when playback started from a cold connection, after the queue is populated. */
  onPlaybackStarted?: (player: Player) => Promise<void>;
}

export interface EnqueueResult {
  songs: SongMetadata[];
  extraMsg: string;
  statusMsg: string;
  didSkipCurrentTrack: boolean;
}

@injectable()
export default class AddQueryToQueue {
  private readonly sponsorBlock?: SponsorBlock;
  private sponsorBlockDisabledUntil?: Date;
  private readonly sponsorBlockTimeoutDelay;
  private readonly cache: KeyValueCacheProvider;

  constructor(@inject(TYPES.Services.GetSongs) private readonly getSongs: GetSongs,
    @inject(TYPES.Managers.Player) private readonly playerManager: PlayerManager,
    @inject(TYPES.Config) private readonly config: Config,
    @inject(TYPES.KeyValueCache) cache: KeyValueCacheProvider) {
    this.sponsorBlockTimeoutDelay = config.SPONSORBLOCK_TIMEOUT;
    this.sponsorBlock = config.ENABLE_SPONSORBLOCK
      ? new SponsorBlock('muse-sb-integration') // UserID matters only for submissions
      : undefined;
    this.cache = cache;
  }

  public async addToQueue({
    query,
    addToFrontOfQueue,
    shuffleAdditions,
    shouldSplitChapters,
    skipCurrentTrack,
    interaction,
  }: {
    query: string;
    addToFrontOfQueue: boolean;
    shuffleAdditions: boolean;
    shouldSplitChapters: boolean;
    skipCurrentTrack: boolean;
    interaction: ChatInputCommandInteraction;
  }): Promise<void> {
    const guildId = interaction.guild!.id;

    // Resolved eagerly, exactly where it always was: a guild with no voice channels
    // must still fail before deferReply so the error stays an ephemeral reply.
    const [targetVoiceChannel] = getMemberVoiceChannel(interaction.member as GuildMember) ?? getMostPopularVoiceChannel(interaction.guild!);

    const enqueued = await this.enqueue({
      guildId,
      query,
      addToFrontOfQueue,
      shuffleAdditions,
      shouldSplitChapters,
      skipCurrentTrack,
      requestedBy: interaction.member!.user.id,
      requestSource: 'discord',
      addedInChannelId: interaction.channel!.id,
      resolveVoiceChannel: () => targetVoiceChannel,
      onSettingsResolved: async ({queueAddResponseEphemeral}) => {
        await interaction.deferReply({ephemeral: queueAddResponseEphemeral});
      },
      onPlaybackStarted: async player => {
        await interaction.editReply({
          embeds: [buildPlayingMessageEmbed(player)],
        });
      },
    });

    const {songs: newSongs, statusMsg, didSkipCurrentTrack} = enqueued;
    const firstSong = newSongs[0];
    let {extraMsg} = enqueued;

    // Build response message
    if (statusMsg !== '') {
      if (extraMsg === '') {
        extraMsg = statusMsg;
      } else {
        extraMsg = `${statusMsg}, ${extraMsg}`;
      }
    }

    if (extraMsg !== '') {
      extraMsg = ` (${extraMsg})`;
    }

    if (newSongs.length === 1) {
      await interaction.editReply(`u betcha, **${firstSong.title}** added to the${addToFrontOfQueue ? ' front of the' : ''} queue${didSkipCurrentTrack ? ' and current track skipped' : ''}${extraMsg}`);
    } else {
      await interaction.editReply(`u betcha, **${firstSong.title}** and ${newSongs.length - 1} other songs were added to the queue${didSkipCurrentTrack ? ' and current track skipped' : ''}${extraMsg}`);
    }
  }

  /**
   * The whole enqueue pipeline with no Discord interaction attached. Slash commands and
   * app commands both land here, so the two surfaces cannot drift apart.
   */
  public async enqueue({
    guildId,
    query,
    addToFrontOfQueue,
    shuffleAdditions,
    shouldSplitChapters,
    skipCurrentTrack,
    requestedBy,
    requestSource,
    addedInChannelId,
    resolveVoiceChannel,
    onSettingsResolved,
    onPlaybackStarted,
  }: EnqueueRequest): Promise<EnqueueResult> {
    const player = this.playerManager.get(guildId);
    const currentQueueEntryId = player.getCurrentQueueEntryId();
    const wasPlayingSong = currentQueueEntryId !== null;

    const settings = await getGuildSettings(guildId);
    const {playlistLimit} = settings;

    await onSettingsResolved?.(settings);

    let [newSongs, extraMsg] = await this.getSongs.getSongs(query, playlistLimit, shouldSplitChapters);

    if (newSongs.length === 0) {
      throw new Error('no songs found');
    }

    if (shuffleAdditions) {
      newSongs = shuffle(newSongs);
    }

    if (this.config.ENABLE_SPONSORBLOCK) {
      newSongs = await Promise.all(newSongs.map(this.skipNonMusicSegments.bind(this)));
    }

    newSongs.forEach((song, index) => {
      player.add({
        ...song,
        addedInChannelId,
        requestedBy,
        requestSource,
      }, {
        immediate: addToFrontOfQueue ?? false,
        immediateOffset: index,
      });
    });

    let statusMsg = '';
    let shouldShowPlayingEmbed = false;

    if (player.voiceConnection === null) {
      await player.connect(await resolveVoiceChannel());

      // Resume / start playback
      await player.play();

      if (wasPlayingSong) {
        statusMsg = 'resuming playback';
      }

      shouldShowPlayingEmbed = true;
    } else if (player.status === STATUS.IDLE) {
      // Player is idle, start playback instead
      await player.play();
    }

    if (!player.getCurrent()) {
      throw new Error('no playable songs found');
    }

    if (shouldShowPlayingEmbed) {
      await onPlaybackStarted?.(player);
    }

    let didSkipCurrentTrack = false;
    if (skipCurrentTrack && isSameQueueEntry(currentQueueEntryId, player.getCurrentQueueEntryId())) {
      try {
        await player.forward(1);
        didSkipCurrentTrack = true;
      } catch (_: unknown) {
        throw new Error('no song to skip to');
      }
    }

    return {songs: newSongs, extraMsg, statusMsg, didSkipCurrentTrack};
  }

  private async skipNonMusicSegments(song: SongMetadata) {
    if (!this.sponsorBlock
          || (this.sponsorBlockDisabledUntil && new Date() < this.sponsorBlockDisabledUntil)
          || song.source !== MediaSource.Youtube
          || !song.url) {
      return song;
    }

    try {
      const segments = await this.cache.wrap(
        async () => this.sponsorBlock?.getSegments(song.url, ['music_offtopic']),
        {
          key: song.url, // Value is too short for hashing
          expiresIn: ONE_HOUR_IN_SECONDS,
        },
      ) ?? [];
      const skipSegments = segments
        .sort((a, b) => a.startTime - b.startTime)
        .reduce((acc: Array<{startTime: number; endTime: number}>, {startTime, endTime}) => {
          const previousSegment = acc[acc.length - 1];
          // If segments overlap merge
          if (previousSegment && previousSegment.endTime > startTime) {
            acc[acc.length - 1].endTime = Math.max(previousSegment.endTime, endTime);
          } else {
            acc.push({startTime, endTime});
          }

          return acc;
        }, []);

      const intro = skipSegments[0];
      const outro = skipSegments.at(-1);
      const shouldTrimIntro = intro && intro.startTime <= 2;
      const shouldTrimOutro = outro && outro.endTime >= song.length - 2;
      if (shouldTrimOutro && (!shouldTrimIntro || outro !== intro)) {
        song.length -= Math.max(0, outro.endTime - outro.startTime);
      }

      if (shouldTrimIntro) {
        song.offset = Math.max(0, Math.floor(intro.endTime));
        song.length -= song.offset;
      }

      song.length = Math.max(0, song.length);

      return song;
    } catch (e) {
      if (!(e instanceof Error)) {
        console.error('Unexpected event occurred while fetching skip segments : ', e);
        return song;
      }

      if (!e.message.includes('404')) {
        // Don't log 404 response, it just means that there are no segments for given video
        console.warn(`Could not fetch skip segments for "${song.url}" :`, e);
      }

      if (e.message.includes('504')) {
        // Stop fetching SponsorBlock data when servers are down
        this.sponsorBlockDisabledUntil = new Date(new Date().getTime() + (this.sponsorBlockTimeoutDelay * 60_000));
      }

      return song;
    }
  }
}
