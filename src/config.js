const env = process.env;
const num = (name, fallback) => (env[name] === undefined || env[name] === '' ? fallback : Number(env[name]));
const isProd = env.NODE_ENV === 'production';

if (isProd) {
  const missing = ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
}

export const config = {
  port: num('PORT', 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  poolSize: num('DB_POOL_SIZE', 10),
  jwtSecret: env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET || 'whsec_dev_only',
  webhookToleranceSeconds: 300,
  evalEnabled: env.EVAL_ENABLED === 'true',
  // 'all' runs the API and the dispatch worker in one process; 'web' / 'worker' split them.
  role: env.PROCESS_ROLE || 'all',
  admin: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD },

  offerTtlSeconds: num('OFFER_TTL_SECONDS', 30),
  riderOfflineSeconds: num('RIDER_OFFLINE_SECONDS', 60),
  riderQuietSeconds: num('RIDER_QUIET_SECONDS', 15),
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  maxRadiusKm: num('DISPATCH_MAX_RADIUS_KM', 10),
  giveUpMinutes: num('DISPATCH_GIVE_UP_MINUTES', 60),
  workerConcurrency: num('WORKER_CONCURRENCY', 6),

  rateLimit: {
    writesPerMinute: num('RATE_LIMIT_WRITES', 1200),
    supportPerMinute: num('RATE_LIMIT_SUPPORT', 30),
    authPerMinute: num('RATE_LIMIT_AUTH', 30),
  },

  geminiKey: env.GEMINI_API_KEY?.trim(), // used first when set
  geminiModel: env.GEMINI_MODEL || 'gemini-4-hydrogen',
  geminiBackupModel: env.GEMINI_BACKUP_MODEL || 'gemini-3.5-flash-lite', // tried if the first one fails
  geminiBaseUrl: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
  anthropicKey: env.ANTHROPIC_API_KEY,
  supportModel: env.SUPPORT_MODEL || 'claude-opus-5-6',
};
