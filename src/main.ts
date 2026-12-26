import { buildApp, seedAdmin } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db/pool.js';
import { redis } from './lib/redis.js';
import { startWorker } from './modules/dispatch.js';
import { closeQueue } from './modules/queue.js';

await migrate();
await seedAdmin();

const stopWorker = config.role === 'api' ? null : startWorker();
// A worker-only process still serves /health for the platform's checks.
const app = await buildApp();
await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ role: config.role, eval: config.evalEnabled, support: config.aiEnabled ? 'claude' : 'rules' }, 'started');

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close();
  await stopWorker?.();
  await closeQueue();
  redis.disconnect();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
