import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z, ZodError } from 'zod';
import { dummyHash, hashPassword, tokens, verifyPassword } from './security.js';
import { taskRoutes } from './tasks.js';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const login = z.strictObject({ email, password: z.string().min(1).max(128) });
const register = login.extend({ password: z.string().min(12).max(128) });

class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  return new RequestError(status, code, message);
}

export function createApp({ db, jwtSecret, logger = console }) {
  if (typeof jwtSecret !== 'string' || Buffer.byteLength(jwtSecret) < 32) {
    throw new Error('JWT_SECRET must contain at least 32 bytes');
  }
  const app = express();
  const jwt = tokens(jwtSecret);
  app.disable('x-powered-by');
  app.use(helmet());

  app.use((req, res, next) => {
    const started = Date.now();
    req.id = randomUUID();
    res.set('X-Request-Id', req.id);
    res.on('finish', () => logger.info(JSON.stringify({
      requestId: req.id, method: req.method, status: res.statusCode, durationMs: Date.now() - started,
    })));
    next();
  });

  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    await db.query('SELECT 1 FROM tasks LIMIT 0');
    res.json({ status: 'ready' });
  });

  app.use('/api/v1', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.use('/api/v1/auth', rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, _res, next) => next(fail(429, 'RATE_LIMITED', 'Try again later')),
  }));

  app.use('/api/v1', (req, _res, next) => {
    if (['POST', 'PATCH'].includes(req.method) && !req.is('application/json')) {
      return next(fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json'));
    }
    next();
  }, express.json({ limit: '32kb' }));

  app.post('/api/v1/auth/register', async (req, res) => {
    const { email, password } = register.parse(req.body);
    const { rows: [user] } = await db.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, created_at`,
      [email, await hashPassword(password)],
    );
    if (!user) throw fail(409, 'EMAIL_IN_USE', 'Email is already registered');
    res.status(201).json({ data: user });
  });

  app.post('/api/v1/auth/login', async (req, res) => {
    const { email, password } = login.parse(req.body);
    const { rows: [user] } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
    const valid = await verifyPassword(password, user?.password_hash ?? dummyHash);
    if (!user || !valid) throw fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    res.json({ data: { accessToken: await jwt.sign(user.id), tokenType: 'Bearer', expiresIn: 900 } });
  });

  app.use('/api/v1/tasks', async (req, res, next) => {
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    try {
      req.userId = z.uuid().parse(await jwt.verify(bearer?.[1] ?? ''));
    } catch {
      res.set('WWW-Authenticate', 'Bearer');
      throw fail(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    }
    next();
  }, taskRoutes(db, fail));

  app.use((_req, _res, next) => next(fail(404, 'ROUTE_NOT_FOUND', 'Route not found')));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({ error: {
        code: 'VALIDATION_ERROR', message: 'Invalid request', requestId: req.id,
        details: error.issues.map(({ path, message }) => ({ path: path.join('.'), message })),
      } });
    }
    const parsing = {
      'request.size.invalid': [400, 'INVALID_BODY_LENGTH', 'Invalid request body length'],
      'entity.parse.failed': [400, 'INVALID_JSON', 'Malformed JSON'],
      'entity.too.large': [413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 32 KB'],
      'encoding.unsupported': [415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported content encoding'],
      'charset.unsupported': [415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported character encoding'],
    };
    const malformedPath = error instanceof URIError && error.status === 400;
    const known = parsing[error.type] ?? (
      malformedPath ? [400, 'INVALID_PATH', 'Malformed path parameter'] : null
    ) ?? (
      error instanceof RequestError
        ? [error.status, error.code, error.message]
        : null
    );
    const [status, code, message] = known ?? (
      req.path === '/health/ready' ? [503, 'NOT_READY', 'Database not ready']
        : [500, 'INTERNAL_ERROR', 'Unexpected server error']
    );
    if (status >= 500) logger.error(JSON.stringify({ requestId: req.id, name: error.name, code: error.code }));
    res.status(status).json({ error: { code, message, requestId: req.id } });
  });
  return app;
}
