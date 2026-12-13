import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { notFound } from './errors.js';
import type { Repository } from './repository.js';

const create = z.strictObject({
  text: z.string().trim().min(1).refine(value => Array.from(value).length <= 5000,
    'В заметке может быть не больше 5 000 символов.'),
});
const change = z.strictObject({ status: z.enum(['active', 'archive']) });

export function notesRouter(repo: Repository) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/', async (req, res) => {
    const data = await repo.read(state => state.notes
      .filter(note => note.owner === req.user!.id)
      .map(({ id, text, createdAt, status }) => ({ id, text, createdAt, status }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    res.json({ data });
  });
  router.post('/', async (req, res) => {
    const { text } = create.parse(req.body);
    const data = await repo.write(state => {
      const note = { id: randomUUID(), text, createdAt: new Date().toISOString(), status: 'active' as const };
      state.notes.push({ ...note, owner: req.user!.id });
      return note;
    });
    res.status(201).json({ data });
  });
  router.put('/:id/status', async (req, res) => {
    const { status } = change.parse(req.body);
    await repo.write(state => {
      const note = state.notes.find(n => n.id === req.params.id && n.owner === req.user!.id);
      if (!note) throw notFound();
      note.status = status;
    });
    res.json({ data: { status } });
  });
  return router;
}
