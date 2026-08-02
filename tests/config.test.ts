import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const loadConfig = async (cacheLimit: string) => {
  vi.stubEnv('DISCORD_TOKEN', 'test-discord-token');
  vi.stubEnv('YOUTUBE_API_KEY', 'test-youtube-key');
  vi.stubEnv('DATA_DIR', '/tmp/muse-config-test');
  vi.stubEnv('CACHE_LIMIT', cacheLimit);
  const {default: Config} = await import('../src/services/config.js');
  return Config;
};

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Config cache limit validation', () => {
  it('rejects a negative cache limit with a clear error', async () => {
    const Config = await loadConfig('-1B');

    expect(() => new Config()).toThrow(/CACHE_LIMIT_IN_BYTES.*non-negative/i);
  });

  it('accepts a zero-byte cache limit', async () => {
    const Config = await loadConfig('0B');

    expect(new Config().CACHE_LIMIT_IN_BYTES).toBe(0);
  });
});

describe('Config API validation', () => {
  it('requires the Discord OAuth client ID and secret together', async () => {
    vi.stubEnv('DISCORD_CLIENT_ID', 'client-id');
    vi.stubEnv('DISCORD_CLIENT_SECRET', '');
    const Config = await loadConfig('2GB');

    expect(() => new Config()).toThrow(/DISCORD_CLIENT_ID.*DISCORD_CLIENT_SECRET.*together/u);
  });

  it('requires API_PUBLIC_URL to be an origin', async () => {
    vi.stubEnv('API_PUBLIC_URL', 'https://muse.example/nested/path');
    const Config = await loadConfig('2GB');

    expect(() => new Config()).toThrow(/API_PUBLIC_URL.*origin/u);
  });

  it('accepts configurable session lifetimes in seconds', async () => {
    vi.stubEnv('SESSION_TTL_SECONDS', '900');
    vi.stubEnv('SESSION_REFRESH_TTL_SECONDS', '86400');
    const Config = await loadConfig('2GB');
    const config = new Config();

    expect(config.SESSION_TTL_SECONDS).toBe(900);
    expect(config.SESSION_REFRESH_TTL_SECONDS).toBe(86_400);
  });

  it('defaults the desktop app handoff to the Musique deep link', async () => {
    vi.stubEnv('APP_DESKTOP_REDIRECT_URL', undefined);
    const Config = await loadConfig('2GB');

    expect(new Config().APP_DESKTOP_REDIRECT_URL).toBe('musique://auth/callback');
  });
});
