# Task Management REST API

A JSON API for personal task queues, built with Node.js 24, Express 5 and PostgreSQL. Users register with an email and password, sign in for a short-lived JWT, and manage tasks with status and priority filters.

## Quick start

Install Node.js 24+ and Docker with Compose. Run the following from the repository root in Bash or WSL.

```bash
npm ci
cp .env.example .env
printf '\nJWT_SECRET=%s\n' "$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')" >> .env
docker compose up -d --wait db
npm run migrate
npm start
```

The API listens on port 3000. With an existing PostgreSQL instance, set `DATABASE_URL` in `.env` and omit the Docker command. Use a newly generated secret and your own database credentials when deploying. The bundled Compose credentials are for local development.

Check readiness with `curl -fsS http://localhost:3000/health/ready`. The migration runs in a transaction and can be safely rerun. Compose retains data across restarts.

## Endpoints

| Method | Path | Bearer token | Success |
| --- | --- | --- | --- |
| GET | `/health/live` | No | 200 |
| GET | `/health/ready` | No | 200 |
| POST | `/api/v1/auth/register` | No | 201 |
| POST | `/api/v1/auth/login` | No | 200 |
| POST | `/api/v1/tasks` | Yes | 201 |
| GET | `/api/v1/tasks` | Yes | 200 |
| GET | `/api/v1/tasks/{id}` | Yes | 200 |
| PATCH | `/api/v1/tasks/{id}` | Yes | 200 |
| DELETE | `/api/v1/tasks/{id}` | Yes | 204 |

Registration and login accept `email` and `password`. Registration requires 12–128 password characters. Login returns `data.accessToken`, `data.tokenType` and `data.expiresIn`. Supply the token in `Authorization: Bearer <token>`.

| Task field | Accepted values | Default |
| --- | --- | --- |
| `title` | 1–160 characters after trimming | Required |
| `description` | Up to 4,000 characters | Empty string |
| `status` | `todo`, `in_progress`, `done` | `todo` |
| `priority` | `low`, `medium`, `high` | `medium` |

The server supplies `id`, `created_at` and `updated_at`. PATCH accepts any nonempty subset of editable fields. POST and PATCH require JSON. List accepts optional `status`, `priority`, `limit` (1–100, default 25) and `offset` (0–100000, default 0). Results are ordered by creation time and then ID, newest first. The response includes `pagination.hasMore`. Offset pages can shift when new tasks are inserted between requests.

### Try the API

```bash
BASE=http://localhost:3000/api/v1
AUTH_JSON='{"email":"dev@example.com","password":"local-demo-passphrase"}'
curl -fsS "$BASE/auth/register" -H 'Content-Type: application/json' -d "$AUTH_JSON"
TOKEN=$(curl -fsS "$BASE/auth/login" -H 'Content-Type: application/json' -d "$AUTH_JSON" |
  node -e 'process.stdin.on("data", c => chunks.push(c)); const chunks = []; process.stdin.on("end", () => console.log(JSON.parse(Buffer.concat(chunks)).data.accessToken))')
curl -fsSi "$BASE/tasks" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"title":"Review API tests","priority":"high"}'
curl -fsS "$BASE/tasks?status=todo&priority=high" -H "Authorization: Bearer $TOKEN"
```

Create returns the task URL in the `Location` header. Use that URL for GET, PATCH and DELETE. To mark it complete, send `{"status":"done"}` with PATCH.

Errors include a stable code and a request ID. Validation errors also include field details.

```json
{
  "error": {
    "code": "TASK_NOT_FOUND",
    "message": "Task not found",
    "requestId": "9526344d-9850-4ee4-8576-56fa27f155da"
  }
}
```

| HTTP status | Meaning |
| --- | --- |
| 400 | Invalid input, query parameter, identifier or JSON |
| 401 | Invalid credentials or missing, expired or invalid token |
| 404 | Unknown route or task outside the authenticated user's task set |
| 409 | Email already registered |
| 413 | Body exceeds 32 KB |
| 415 | Unsupported content type, encoding or charset |
| 429 | Authentication rate limit exceeded |
| 500 | Unexpected failure |
| 503 | Database or task schema unavailable to readiness check |

## Design decisions

- Every task query includes the authenticated owner's ID. Updates and deletes enforce ownership in their SQL statements. Missing and foreign tasks share the same response.
- Passwords use scrypt with unique random salts. The database enforces unique normalized emails even when two registration requests race.
- JWTs expire after 15 minutes and are verified against the configured issuer, audience and signing algorithm. Clients can sign in again when a token expires.
- SQL parameters, strict input schemas and database constraints protect separate layers. Structured request logs include IDs, timing and status without logging credentials or task bodies.
- The auth limit is in memory and applied per IP. A multi-replica deployment needs a shared limiter and a proxy trust configuration matched to its ingress. Terminate TLS at the ingress and store database credentials and signing keys as secrets.

## Verification

`npm test` runs the integration suite over HTTP with an embedded PostgreSQL engine. It checks account creation, concurrent duplicate registration, authentication failures, task lifecycle, pagination, cross-user access and invalid input.

The GitHub Actions workflow runs the same suite against PostgreSQL 17. To use a PostgreSQL server manually, run `TEST_DATABASE_URL=<connection-string> npm test` with a fresh dedicated test database. The suite creates its schema in that database.
