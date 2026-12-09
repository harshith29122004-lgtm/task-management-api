import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { SignJWT } from 'jose';
import { createApp } from '../src/app.js';

const secret = 'integration-test-key-not-for-production';
const logger = { info() {}, error() {} };
const db = process.env.TEST_DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
  : new PGlite();
const database = {
  async query(sql, values) {
    const result = await db.query(sql, values);
    return { rows: result.rows, rowCount: result.rowCount ?? result.affectedRows };
  },
};
let server;
let base;

before(async () => {
  const schema = await readFile(new URL('../db/001-initial.sql', import.meta.url), 'utf8');
  if (process.env.TEST_DATABASE_URL) await db.query(schema);
  else await db.exec(schema);
  server = createApp({ db: database, jwtSecret: secret, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (process.env.TEST_DATABASE_URL) await db.end();
  else await db.close();
});

async function request(path, { method = 'GET', token, body, raw, headers = {} } = {}) {
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, {
    method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { status: response.status, headers: response.headers,
    payload: response.status === 204 ? null : await response.json() };
}

const auth = '/api/v1/auth';
const tasks = '/api/v1/tasks';
const password = 'test password for integration';

async function account(email) {
  assert.equal((await request(auth + '/register', { method: 'POST', body: { email, password } })).status, 201);
  const result = await request(auth + '/login', { method: 'POST', body: { email, password } });
  assert.equal(result.status, 200);
  return result.payload.data.accessToken;
}

test('health checks return status and request ID', async () => {
  assert.equal((await request('/health/live')).status, 200);
  const result = await request('/health/ready');
  assert.equal(result.status, 200);
  assert.ok(result.headers.get('x-request-id'));
});

test('concurrent registration normalizes email and persists only a password hash', async () => {
  const register = (email) => request(auth + '/register', { method: 'POST', body: { email, password } });
  const results = await Promise.all([register('unique@example.com'), register(' UNIQUE@EXAMPLE.COM ')]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  const created = results.find(({ status }) => status === 201).payload.data;
  assert.equal(created.email, 'unique@example.com');
  assert.equal(created.password_hash, undefined);
  const { rows: [user] } = await database.query('SELECT password_hash FROM users WHERE id = $1', [created.id]);
  assert.match(user.password_hash, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
});

test('bad credentials return the same public error for known and unknown emails', async () => {
  for (const email of ['unique@example.com', 'unknown@example.com']) {
    const result = await request(auth + '/login', { method: 'POST', body: { email, password: 'wrong' } });
    assert.equal(result.status, 401);
    assert.equal(result.payload.error.code, 'INVALID_CREDENTIALS');
  }
});

test('missing, malformed, expired and foreign-audience tokens are rejected', async () => {
  const signed = (aud, exp) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' })
    .setSubject('be52659c-0aaa-4cf8-a6d4-cb994439be2c').setIssuer('task-management-api')
    .setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(new TextEncoder().encode(secret));
  for (const token of [undefined, 'bad.jwt', await signed('task-management-client', '0s'),
    await signed('another-app', '15m')]) {
    const result = await request(tasks, { token });
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('www-authenticate'), 'Bearer');
  }
});

test('task lifecycle supports defaults, partial updates, filtering and pagination', async () => {
  const token = await account('lifecycle@example.com');
  const create = (title) => request(tasks, { method: 'POST', token, body: { title } });
  const first = await create(' First task ');
  assert.equal(first.status, 201);
  assert.equal(first.payload.data.title, 'First task');
  assert.equal(first.payload.data.status, 'todo');
  assert.equal(first.payload.data.priority, 'medium');
  const path = first.headers.get('location');
  assert.equal((await request(path, { token })).status, 200);
  assert.equal((await create('Second task')).status, 201);
  const page = await request(tasks + '?limit=1', { token });
  assert.equal(page.payload.data.length, 1);
  assert.equal(page.payload.pagination.hasMore, true);
  const secondPage = await request(tasks + '?limit=1&offset=1', { token });
  assert.notEqual(page.payload.data[0].id, secondPage.payload.data[0].id);
  const updated = await request(path, { method: 'PATCH', token, body: { status: 'done', priority: 'high' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.payload.data.title, 'First task');
  const filtered = await request(tasks + '?status=done&priority=high', { token });
  assert.deepEqual(filtered.payload.data.map(({ id }) => id), [first.payload.data.id]);
  assert.equal((await request(path, { method: 'DELETE', token })).status, 204);
  assert.equal((await request(path, { token })).status, 404);
  assert.equal((await request(path, { method: 'DELETE', token })).status, 404);
});

test('another account cannot list, read, edit or delete a task', async () => {
  const owner = await account('owner@example.com');
  const visitor = await account('visitor@example.com');
  const created = await request(tasks, { method: 'POST', token: owner, body: { title: 'Private task' } });
  const path = created.headers.get('location');
  assert.deepEqual((await request(tasks, { token: visitor })).payload.data, []);
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    const body = method === 'PATCH' ? { title: 'Edited' } : undefined;
    const result = await request(path, { method, token: visitor, body });
    assert.equal(result.status, 404);
    assert.equal(result.payload.error.code, 'TASK_NOT_FOUND');
  }
  assert.equal((await request(path, { token: owner })).payload.data.title, 'Private task');
});

test('request validation rejects unknown fields, invalid values and malformed bodies', async () => {
  const token = await account('validation@example.com');
  for (const body of [
    { title: ' ' }, { title: 'Valid', owner_id: 'spoof' },
    { title: 'Valid', status: 'bad' }, { title: 'Text', description: String.fromCharCode(0) },
  ]) {
    assert.equal((await request(tasks, { method: 'POST', token, body })).status, 400);
  }
  assert.equal((await request(tasks + '/invalid-id', { token })).status, 400);
  assert.equal((await request(tasks + '?limit=101', { token })).status, 400);
  assert.equal((await request(tasks, { method: 'POST', token, raw: '{' })).status, 400);
  assert.equal((await request(tasks, { method: 'POST', token, body: { title: 'x'.repeat(33000) } })).status, 413);
});
