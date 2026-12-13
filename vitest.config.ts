import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: { ORIGIN_TOKEN: 'test-token-not-a-real-secret', ORIGIN_BASE_URL: 'https://origin.test' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
});
