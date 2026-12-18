import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { branchStatus } from './services/branch.service';
import { env } from './config/env';
import { errorHandler, notFound } from './middleware/errorHandler';
import routes from './routes';

const app = express();
app.set('trust proxy', true);
app.use(helmet());
app.use(cors({ origin: env.corsOrigin === '*' ? true : env.corsOrigin.split(',') }));
app.use('/api/members', express.json({ limit: '8mb' })); // member forms carry pictures (base64)
app.use(express.json({ limit: '1mb' }));
if (env.nodeEnv !== 'test') app.use(morgan('dev'));

app.get('/health', async (_req, res) => {
  const branches = await branchStatus();
  const ok = branches.every((b) => b.reachable);
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', branches });
});

app.use('/api', routes);
app.use(notFound);
app.use(errorHandler);

export default app;
