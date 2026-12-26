const env = process.env;
const num = (name: string, fallback: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
};
const flag = (name: string) => env[name] === 'true' || env[name] === '1';
const required = (name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`${name} is required (see .env.example)`);
  return v;
};

const role = env.ROLE || 'all';
if (!['all', 'api', 'worker'].includes(role)) throw new Error('ROLE must be all, api or worker');

export const config = {
  role: role as 'all' | 'api' | 'worker',
  port: num('PORT', 3000),
  databaseUrl: required('DATABASE_URL'),
  redisUrl: required('REDIS_URL'),
  dbPool: num('DB_POOL', 20),
  jwtSecret: required('JWT_SECRET'),
  webhookSecret: required('PAYMENT_WEBHOOK_SECRET'),
  webhookToleranceSec: 300,
  evalEnabled: flag('EVAL_ENABLED'),
  mockPayments: flag('MOCK_PAYMENTS'),
  trustProxyHops: num('TRUST_PROXY_HOPS', 1),
  adminEmail: env.ADMIN_EMAIL || '',
  adminPassword: env.ADMIN_PASSWORD || '',

  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  /** A rider who let an offer lapse is not offered the same order again for this long. */
  offerCooldownMs: num('OFFER_COOLDOWN_MS', 60_000),
  riderOfflineMs: num('RIDER_OFFLINE_MS', 60_000),
  radiusM: num('DISPATCH_RADIUS_M', 5_000),
  maxRadiusM: num('DISPATCH_MAX_RADIUS_M', 10_000),
  sweepMs: num('SWEEP_MS', 1_000),
  redispatchMs: num('REDISPATCH_MS', 2_000),
  /** A cooked order nobody could collect for this long is cancelled and refunded. */
  giveUpMs: num('DISPATCH_GIVE_UP_MS', 15 * 60_000),
  dispatchConcurrency: num('DISPATCH_CONCURRENCY', 10),
  queuePrefix: env.QUEUE_PREFIX || 'tomato',

  prepSec: num('PREP_SECONDS', 900),
  riderSpeedMps: num('RIDER_SPEED_MPS', 6.5),

  /** Requests per minute per signed-in user (or per IP when anonymous). */
  rateLimit: num('RATE_LIMIT_PER_MIN', 1_200),
  supportRateLimit: num('SUPPORT_RATE_LIMIT_PER_MIN', 30),
  authRateLimit: num('AUTH_RATE_LIMIT_PER_MIN', 30),

  /** auto: use Claude when a credential is in the environment. on: also for an `ant auth login` profile. */
  aiEnabled: env.AI_SUPPORT === 'on' || (env.AI_SUPPORT !== 'off' && Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)),
  logLevel: env.LOG_LEVEL || 'info',
};

if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
