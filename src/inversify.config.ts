import 'reflect-metadata';
import {Container} from 'inversify';
import {TYPES} from './types.js';
import Bot from './bot.js';
import {Client, GatewayIntentBits} from 'discord.js';
import ConfigProvider from './services/config.js';

// Managers
import PlayerManager from './managers/player.js';

// Services
import AddQueryToQueue from './services/add-query-to-queue.js';
import GetSongs from './services/get-songs.js';
import YoutubeAPI from './services/youtube-api.js';
import SpotifyAPI from './services/spotify-api.js';

// Commands
import Command from './commands/index.js';
import Clear from './commands/clear.js';
import Config from './commands/config.js';
import Disconnect from './commands/disconnect.js';
import Favorites from './commands/favorites.js';
import ForwardSeek from './commands/fseek.js';
import LoopQueue from './commands/loop-queue.js';
import Loop from './commands/loop.js';
import Move from './commands/move.js';
import Next from './commands/next.js';
import NowPlaying from './commands/now-playing.js';
import Pause from './commands/pause.js';
import Play from './commands/play.js';
import QueueCommand from './commands/queue.js';
import Remove from './commands/remove.js';
import Replay from './commands/replay.js';
import Resume from './commands/resume.js';
import Seek from './commands/seek.js';
import Shuffle from './commands/shuffle.js';
import Skip from './commands/skip.js';
import Stop from './commands/stop.js';
import Unskip from './commands/unskip.js';
import Volume from './commands/volume.js';
import ThirdParty from './services/third-party.js';
import FileCacheProvider from './services/file-cache.js';
import KeyValueCacheProvider from './services/key-value-cache.js';

// App control surface
import ApiServer from './api/server.js';
import ApiCommandHandler from './api/commands.js';
import MemberResolver from './api/auth/member-resolver.js';
import CapabilityResolver from './api/auth/capabilities.js';
import SessionStore from './api/auth/sessions.js';
import DiscordOAuth from './api/auth/oauth.js';

const container = new Container();

// Intents
const intents: GatewayIntentBits[] = [];
intents.push(GatewayIntentBits.Guilds); // To listen for guildCreate event
intents.push(GatewayIntentBits.GuildMessageReactions); // To listen for message reactions (messageReactionAdd event)
intents.push(GatewayIntentBits.GuildVoiceStates); // To listen for voice state changes (voiceStateUpdate event)

// Bot
container.bind<Bot>(TYPES.Bot).to(Bot).inSingletonScope();
container.bind<Client>(TYPES.Client).toConstantValue(new Client({intents}));

// Managers
container.bind<PlayerManager>(TYPES.Managers.Player).to(PlayerManager).inSingletonScope();

// Config values
container.bind(TYPES.Config).toConstantValue(new ConfigProvider());

// Services
container.bind<GetSongs>(TYPES.Services.GetSongs).to(GetSongs).inSingletonScope();
container.bind<AddQueryToQueue>(TYPES.Services.AddQueryToQueue).to(AddQueryToQueue).inSingletonScope();
container.bind<YoutubeAPI>(TYPES.Services.YoutubeAPI).to(YoutubeAPI).inSingletonScope();

// Only instanciate spotify dependencies if the Spotify client ID and secret are set
const config = container.get<ConfigProvider>(TYPES.Config);
if (config.SPOTIFY_CLIENT_ID !== '' && config.SPOTIFY_CLIENT_SECRET !== '') {
  container.bind<SpotifyAPI>(TYPES.Services.SpotifyAPI).to(SpotifyAPI).inSingletonScope();
  container.bind(TYPES.ThirdParty).to(ThirdParty);
}

// Commands
[
  Clear,
  Config,
  Disconnect,
  Favorites,
  ForwardSeek,
  LoopQueue,
  Loop,
  Move,
  Next,
  NowPlaying,
  Pause,
  Play,
  QueueCommand,
  Remove,
  Replay,
  Resume,
  Seek,
  Shuffle,
  Skip,
  Stop,
  Unskip,
  Volume,
].forEach(command => {
  container.bind<Command>(TYPES.Command).to(command).inSingletonScope();
});

// Static libraries
container.bind(TYPES.FileCache).to(FileCacheProvider);
container.bind(TYPES.KeyValueCache).to(KeyValueCacheProvider);

// App control surface. Bound lazily so the HTTP/WS server is only constructed when the
// API is actually enabled.
container.bind<ApiServer>(TYPES.ApiServer).toDynamicValue(context => {
  const client = context.container.get<Client>(TYPES.Client);
  const playerManager = context.container.get<PlayerManager>(TYPES.Managers.Player);
  const addQueryToQueue = context.container.get<AddQueryToQueue>(TYPES.Services.AddQueryToQueue);
  const apiConfig = context.container.get<ConfigProvider>(TYPES.Config);

  const members = new MemberResolver(client);
  const capabilities = new CapabilityResolver();

  return new ApiServer({
    options: {
      port: apiConfig.API_PORT,
      host: apiConfig.API_HOST,
      webRedirectUrl: apiConfig.APP_WEB_REDIRECT_URL,
      desktopRedirectUrl: apiConfig.APP_DESKTOP_REDIRECT_URL,
    },
    client,
    playerManager,
    handler: new ApiCommandHandler({client, playerManager, addQueryToQueue, members, capabilities}),
    sessions: new SessionStore({
      ttlSeconds: apiConfig.SESSION_TTL_SECONDS,
      refreshTtlSeconds: apiConfig.SESSION_REFRESH_TTL_SECONDS,
    }),
    oauth: new DiscordOAuth({
      clientId: apiConfig.DISCORD_CLIENT_ID,
      clientSecret: apiConfig.DISCORD_CLIENT_SECRET,
      publicUrl: apiConfig.API_PUBLIC_URL,
    }),
  });
}).inSingletonScope();

export default container;
