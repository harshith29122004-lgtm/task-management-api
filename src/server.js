import pg from 'pg';
import { createApp } from './app.js';

const { DATABASE_URL, JWT_SECRET, PORT = '3000' } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!/^\d+$/.test(PORT) || Number(PORT) < 1 || Number(PORT) > 65535) throw new Error('Invalid PORT');

const db = new pg.Pool({
  connectionString: DATABASE_URL, connectionTimeoutMillis: 5000,
  statement_timeout: 5000, max: 10,
});
db.on('error', (error) => console.error('Idle database connection failed', error.code));
const server = createApp({ db, jwtSecret: JWT_SECRET }).listen(Number(PORT), () => {
  console.log('Listening on port ' + PORT);
});
server.requestTimeout = 15000;

function shutdown() {
  const timeout = setTimeout(() => process.exit(1), 10000).unref();
  server.close(async (error) => {
    try {
      await db.end();
      process.exitCode = error ? 1 : 0;
    } finally {
      clearTimeout(timeout);
    }
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
