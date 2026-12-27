import { config } from './config.js';
import { createApp } from './app.js';
import { migrate, pool } from './db.js';
import { closeRedis } from './redis.js';
import { ensureAdmin } from './routes/auth.js';
import { ensureDemoUsers } from './demo.js';
import { startDispatchWorker } from './modules/dispatch.js';
import { sweepOffline } from './modules/locations.js';

await migrate();
await ensureAdmin();
if (config.evalEnabled) await ensureDemoUsers();

let stopWorker = async () => {};
let sweeper;
if (config.role !== 'web') {
  stopWorker = await startDispatchWorker();
  sweeper = setInterval(() => sweepOffline().catch((err) => console.error('offline sweep failed', err.message)), 5000);
}

const server = config.role === 'worker' ? null : createApp().listen(config.port, () => console.log(`Tomato Live listening on :${config.port} (${config.role})`));

async function shutdown() {
  setTimeout(() => process.exit(1), 10_000).unref();
  clearInterval(sweeper);
  await stopWorker(); // finish the current batch; anything unfinished is picked up after restart
  if (server) {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections(); // open tracking streams would otherwise never end; clients reconnect
    await closed;
  }
  await pool.end();
  await closeRedis();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
