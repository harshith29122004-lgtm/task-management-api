import { Router } from 'express';
import { z } from 'zod';

const databaseText = z.string().refine(
  (value) => !value.includes(String.fromCharCode(0)), 'Text cannot contain a null character',
);
const fields = {
  title: z.string().trim().min(1).max(160).pipe(databaseText),
  description: z.string().max(4000).pipe(databaseText),
  status: z.enum(['todo', 'in_progress', 'done']),
  priority: z.enum(['low', 'medium', 'high']),
};
const createTask = z.strictObject({ ...fields, description: fields.description.default(''),
  status: fields.status.default('todo'), priority: fields.priority.default('medium') });
const updateTask = z.strictObject(fields).partial().refine(
  (value) => Object.keys(value).length > 0, 'Provide at least one field',
);
const listQuery = z.strictObject({
  status: fields.status.optional(),
  priority: fields.priority.optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).prefault('25'),
  offset: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(100000)).prefault('0'),
});

const columns = 'id, title, description, status, priority, created_at, updated_at';

export function taskRoutes(db, fail) {
  const router = Router();

  router.param('id', (req, _res, next, value) => {
    const result = z.uuid().safeParse(value);
    if (!result.success) return next(result.error);
    req.taskId = result.data;
    next();
  });

  router.post('/', async (req, res) => {
    const task = createTask.parse(req.body);
    const { rows: [created] } = await db.query(
      `INSERT INTO tasks (owner_id, title, description, status, priority)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${columns}`,
      [req.userId, task.title, task.description, task.status, task.priority],
    );
    res.location('/api/v1/tasks/' + created.id).status(201).json({ data: created });
  });

  router.get('/', async (req, res) => {
    const { status, priority, limit, offset } = listQuery.parse(req.query);
    const { rows } = await db.query(
      `SELECT ${columns} FROM tasks WHERE owner_id = $1
       AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR priority = $3)
       ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`,
      [req.userId, status ?? null, priority ?? null, limit + 1, offset],
    );
    res.json({ data: rows.slice(0, limit), pagination: { limit, offset, hasMore: rows.length > limit } });
  });

  router.get('/:id', async (req, res) => {
    const { rows: [task] } = await db.query(
      `SELECT ${columns} FROM tasks WHERE owner_id = $1 AND id = $2`, [req.userId, req.taskId],
    );
    if (!task) throw fail(404, 'TASK_NOT_FOUND', 'Task not found');
    res.json({ data: task });
  });

  router.patch('/:id', async (req, res) => {
    const task = updateTask.parse(req.body);
    const { rows: [updated] } = await db.query(
      `UPDATE tasks SET title = COALESCE($3, title), description = COALESCE($4, description),
       status = COALESCE($5, status), priority = COALESCE($6, priority), updated_at = clock_timestamp()
       WHERE owner_id = $1 AND id = $2 RETURNING ${columns}`,
      [req.userId, req.taskId, task.title ?? null, task.description ?? null,
        task.status ?? null, task.priority ?? null],
    );
    if (!updated) throw fail(404, 'TASK_NOT_FOUND', 'Task not found');
    res.json({ data: updated });
  });

  router.delete('/:id', async (req, res) => {
    const { rowCount } = await db.query('DELETE FROM tasks WHERE owner_id = $1 AND id = $2',
      [req.userId, req.taskId]);
    if (!rowCount) throw fail(404, 'TASK_NOT_FOUND', 'Task not found');
    res.sendStatus(204);
  });

  return router;
}
