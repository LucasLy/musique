import makeDir from 'make-dir';
import path from 'path';
import container from './inversify.config.js';
import {TYPES} from './types.js';
import Bot from './bot.js';
import Config from './services/config.js';
import FileCacheProvider from './services/file-cache.js';
import prepareYtDlp from './utils/prepare-yt-dlp.js';
import ApiServer from './api/server.js';

const bot = container.get<Bot>(TYPES.Bot);

const startBot = async () => {
  // Create data directories if necessary
  const config = container.get<Config>(TYPES.Config);

  await makeDir(config.DATA_DIR);
  await makeDir(config.CACHE_DIR);
  await makeDir(path.join(config.CACHE_DIR, 'tmp'));

  await container.get<FileCacheProvider>(TYPES.FileCache).cleanup();
  await prepareYtDlp(config);

  await bot.register();
  await startApiServer(config);
};

/**
 * Starts the app control surface alongside the bot, in-process. A failure here must not
 * take Discord down with it: chat commands work with or without the API.
 *
 * The API is enabled only by configuring Discord OAuth2. There is deliberately no shared
 * credential or unauthenticated fallback.
 */
const startApiServer = async (config: Config) => {
  const hasOAuth = config.DISCORD_CLIENT_ID !== '' && config.DISCORD_CLIENT_SECRET !== '';

  if (!hasOAuth) {
    console.log('🔌 app API disabled (set DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET to enable)');
    return;
  }

  try {
    const apiServer = container.get<ApiServer>(TYPES.ApiServer);
    await apiServer.start();
    console.log(`🔌 app API listening on http://${config.API_HOST}:${apiServer.port}`);
  } catch (error) {
    console.error('Failed to start the app API. The bot will keep running without it:', error);
  }
};

export {startBot};
