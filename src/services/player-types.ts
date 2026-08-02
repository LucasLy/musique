import type {Snowflake} from 'discord.js';
import type {Except} from 'type-fest';

export enum MediaSource {
  Youtube,
  HLS,
}

export interface QueuedPlaylist {
  title: string;
  source: string;
}

export interface SongMetadata {
  title: string;
  artist: string;
  url: string; // For YT, it's the video ID (not the full URI)
  length: number;
  offset: number;
  playlist: QueuedPlaylist | null;
  isLive: boolean;
  thumbnailUrl: string | null;
  source: MediaSource;
}

/**
 * Which control surface asked for a track. `SongMetadata.source` is the media
 * provider (YouTube/HLS) and is unrelated.
 */
export type RequestSource = 'discord' | 'app';

export interface QueuedSong extends SongMetadata {
  /**
   * Stable identity for this queue entry, assigned by {@link Player.add} and unique for
   * the life of the process. Survives reordering, and differs between two copies of the
   * same song queued twice.
   *
   * The app API addresses tracks by this rather than by position, so a remove issued
   * against a stale view fails loudly instead of hitting whatever slid into that slot.
   */
  id: string;
  /** Text channel the request came from. Null for requests with no channel (the app). */
  addedInChannelId: Snowflake | null;
  /**
   * Discord user ID to attribute the request to. Rendered as a mention in embeds, so it
   * must always be a valid snowflake. Slash commands use the invoking member; app
   * requests use the authenticated user behind the session.
   */
  requestedBy: Snowflake;
  requestSource: RequestSource;
}

/** A song on its way into the queue: everything except the ID the player assigns. */
export type QueuedSongInput = Except<QueuedSong, 'id'>;

export type AgeRestrictedFallbackResolver = (song: QueuedSong) => Promise<SongMetadata | null>;

export enum STATUS {
  PLAYING,
  PAUSED,
  IDLE,
}

/** Why the current track changed, for clients that want to distinguish user intent from automation. */
export type TrackChangeReason =
  | 'advance'
  | 'auto-advance'
  | 'back'
  | 'replaced'
  | 'unplayable-skip';

export type QueueChangeReason =
  | 'add'
  | 'clear'
  | 'move'
  | 'remove'
  | 'shuffle'
  | 'stop';

/**
 * Emitted on every player state change. Consumers coalesce these into snapshots;
 * the player itself stores no derived copy of its state.
 *
 * Deliberately no `error` event: Node's EventEmitter throws when an `error` event
 * is emitted with no listener attached, which would take the bot down whenever no
 * API client is connected.
 */
export interface PlayerEvents {
  statusChange: (oldStatus: STATUS, newStatus: STATUS) => void;
  trackChange: (reason: TrackChangeReason) => void;
  queueChange: (reason: QueueChangeReason) => void;
  /** Playback anchor moved within the current track (seek, replay, loop restart). */
  seek: () => void;
  /** Volume the user asked for, via /volume or the app. */
  volumeChange: (level: number) => void;
  /**
   * Effective volume changed because someone started or stopped speaking. Fires at
   * voice-activity rates, so consumers must debounce before broadcasting.
   */
  duckingChange: (isDucking: boolean, effectiveLevel: number) => void;
  loopChange: (loopCurrentSong: boolean, loopCurrentQueue: boolean) => void;
  connectionChange: (isConnected: boolean) => void;
}

export const DEFAULT_VOLUME = 100;
