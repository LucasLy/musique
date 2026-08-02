import dotenv from 'dotenv';
import 'reflect-metadata';
import {injectable} from 'inversify';
import path from 'path';
import xbytes from 'xbytes';
import {ConditionalKeys} from 'type-fest';
import {ActivityType, PresenceStatusData} from 'discord.js';
dotenv.config({path: process.env.ENV_FILE ?? path.resolve(process.cwd(), '.env')});

export const DATA_DIR = path.resolve(process.env.DATA_DIR ? process.env.DATA_DIR : './data');

const firstNonEmpty = (...values: Array<string | undefined>) => values
  .map(value => value?.trim())
  .find((value): value is string => Boolean(value));

// Read ahead of CONFIG_MAP because API_PUBLIC_URL's default is derived from it.
const API_PORT = parseInt(process.env.API_PORT ?? '3001', 10);

const CONFIG_MAP = {
  DISCORD_TOKEN: firstNonEmpty(process.env.DISCORD_TOKEN),
  YOUTUBE_API_KEY: firstNonEmpty(process.env.YOUTUBE_API_KEY),
  SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID ?? '',
  SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET ?? '',
  REGISTER_COMMANDS_ON_BOT: process.env.REGISTER_COMMANDS_ON_BOT === 'true',
  DATA_DIR,
  CACHE_DIR: path.join(DATA_DIR, 'cache'),
  CACHE_LIMIT_IN_BYTES: xbytes.parseSize(process.env.CACHE_LIMIT ?? '2GB'),
  BOT_STATUS: process.env.BOT_STATUS ?? 'online',
  BOT_ACTIVITY_TYPE: process.env.BOT_ACTIVITY_TYPE ?? 'LISTENING',
  BOT_ACTIVITY_URL: process.env.BOT_ACTIVITY_URL ?? '',
  BOT_ACTIVITY: process.env.BOT_ACTIVITY ?? 'music',
  ENABLE_SPONSORBLOCK: process.env.ENABLE_SPONSORBLOCK === 'true',
  SPONSORBLOCK_TIMEOUT: parseInt(process.env.SPONSORBLOCK_TIMEOUT ?? '5', 10),
  YT_DLP_PATH: firstNonEmpty(process.env.YT_DLP_PATH, process.env.MUSE_BUNDLED_YT_DLP_PATH) ?? 'yt-dlp',
  YT_DLP_AUTO_UPDATE: process.env.YT_DLP_AUTO_UPDATE === 'true',
  API_PORT,
  API_HOST: process.env.API_HOST ?? '127.0.0.1',
  // The app control surface is off unless Discord OAuth2 is configured: an
  // unauthenticated playback API is worse than no API.
  DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID ?? '',
  DISCORD_CLIENT_SECRET: process.env.DISCORD_CLIENT_SECRET ?? '',
  /**
   * Origin the API is reachable at from a browser. Used to build the `redirect_uri`
   * sent to Discord, which must byte-for-byte match a URI registered in the developer
   * portal — including scheme, port, and absence of a trailing slash.
   */
  API_PUBLIC_URL: (process.env.API_PUBLIC_URL ?? `http://127.0.0.1:${API_PORT}`).replace(/\/+$/, ''),
  /** Where the browser lands after a successful web login. Session token in the fragment. */
  APP_WEB_REDIRECT_URL: process.env.APP_WEB_REDIRECT_URL ?? '',
  /** Where the installed desktop app is handed its session after the Discord callback. */
  APP_DESKTOP_REDIRECT_URL: process.env.APP_DESKTOP_REDIRECT_URL ?? 'musique://auth/callback',
  SESSION_TTL_SECONDS: parseInt(process.env.SESSION_TTL_SECONDS ?? '43200', 10),
  SESSION_REFRESH_TTL_SECONDS: parseInt(process.env.SESSION_REFRESH_TTL_SECONDS ?? '2592000', 10),
} as const;

const BOT_ACTIVITY_TYPE_MAP = {
  PLAYING: ActivityType.Playing,
  LISTENING: ActivityType.Listening,
  WATCHING: ActivityType.Watching,
  STREAMING: ActivityType.Streaming,
} as const;

const validateOAuthConfig = (clientId: string, clientSecret: string): void => {
  if ((clientId !== '') !== (clientSecret !== '')) {
    throw new Error('DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET must be configured together');
  }
};

const validateApiPublicUrl = (value: string): void => {
  const publicUrl = new URL(value);

  if (!['http:', 'https:'].includes(publicUrl.protocol)
    || publicUrl.pathname !== '/'
    || publicUrl.search !== ''
    || publicUrl.hash !== '') {
    throw new Error('API_PUBLIC_URL must be an HTTP(S) origin with no path, query, or fragment');
  }
};

@injectable()
export default class Config {
  readonly DISCORD_TOKEN!: string;
  readonly YOUTUBE_API_KEY!: string;
  readonly SPOTIFY_CLIENT_ID!: string;
  readonly SPOTIFY_CLIENT_SECRET!: string;
  readonly REGISTER_COMMANDS_ON_BOT!: boolean;
  readonly DATA_DIR!: string;
  readonly CACHE_DIR!: string;
  readonly CACHE_LIMIT_IN_BYTES!: number;
  readonly BOT_STATUS!: PresenceStatusData;
  readonly BOT_ACTIVITY_TYPE!: Exclude<ActivityType, ActivityType.Custom>;
  readonly BOT_ACTIVITY_URL!: string;
  readonly BOT_ACTIVITY!: string;
  readonly ENABLE_SPONSORBLOCK!: boolean;
  readonly SPONSORBLOCK_TIMEOUT!: number;
  readonly YT_DLP_PATH!: string;
  readonly YT_DLP_AUTO_UPDATE!: boolean;
  readonly API_PORT!: number;
  readonly API_HOST!: string;
  readonly DISCORD_CLIENT_ID!: string;
  readonly DISCORD_CLIENT_SECRET!: string;
  readonly API_PUBLIC_URL!: string;
  readonly APP_WEB_REDIRECT_URL!: string;
  readonly APP_DESKTOP_REDIRECT_URL!: string;
  readonly SESSION_TTL_SECONDS!: number;
  readonly SESSION_REFRESH_TTL_SECONDS!: number;

  constructor() {
    for (const [key, value] of Object.entries(CONFIG_MAP)) {
      if (typeof value === 'undefined') {
        console.error(`Missing environment variable for ${key}`);
        process.exit(1);
      }

      if (key === 'BOT_ACTIVITY_TYPE') {
        this[key] = BOT_ACTIVITY_TYPE_MAP[(value as string).toUpperCase() as keyof typeof BOT_ACTIVITY_TYPE_MAP];
        continue;
      }

      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw new Error(`Invalid numeric value for ${key}`);
        }

        if (key === 'CACHE_LIMIT_IN_BYTES' && value < 0) {
          throw new Error('Invalid numeric value for CACHE_LIMIT_IN_BYTES: value must be non-negative');
        }

        if (key === 'API_PORT' && (value < 0 || value > 65535)) {
          throw new Error('Invalid numeric value for API_PORT: value must be between 0 and 65535');
        }

        // A non-positive lifetime would mint sessions that are already expired, which
        // presents as "login succeeds but the socket closes immediately".
        if ((key === 'SESSION_TTL_SECONDS' || key === 'SESSION_REFRESH_TTL_SECONDS') && value <= 0) {
          throw new Error(`Invalid numeric value for ${key}: value must be greater than 0`);
        }

        this[key as ConditionalKeys<typeof CONFIG_MAP, number>] = value;
      } else if (typeof value === 'string') {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        (this as any)[key] = value.trim();
      } else if (typeof value === 'boolean') {
        this[key as ConditionalKeys<typeof CONFIG_MAP, boolean>] = value;
      } else {
        throw new Error(`Unsupported type for ${key}`);
      }
    }

    validateOAuthConfig(this.DISCORD_CLIENT_ID, this.DISCORD_CLIENT_SECRET);
    validateApiPublicUrl(this.API_PUBLIC_URL);
  }
}
