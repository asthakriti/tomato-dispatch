import { defineConfig } from 'vitest/config';

// Each file gets its own Postgres database and queue prefix, but files share Redis GEO, so every
// test file works in a different city. That lets them all run in parallel.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5433/tomato',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6380/9',
      JWT_SECRET: 'test-secret-test-secret-test-secret-1',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      EVAL_ENABLED: 'true',
      MOCK_PAYMENTS: 'true',
      AI_SUPPORT: 'off',
      LOG_LEVEL: 'silent',
      RATE_LIMIT_PER_MIN: '100000',
      DB_POOL: '10',
    },
  },
});
