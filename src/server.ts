import app from './app';
import { closeAllPools } from './config/db';
import { env } from './config/env';
import { ensureUploadDirs } from './utils/uploads';

ensureUploadDirs();

const server = app.listen(env.port, () => console.log(`SRCDC API running on http://localhost:${env.port} (${env.nodeEnv})`));

const shutdown = () => server.close(async () => { await closeAllPools(); process.exit(0); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
