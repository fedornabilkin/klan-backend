import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { DatabaseState, Repository } from './repository.js';
import { forbidden, HttpError, notFound } from './errors.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const definition = z.strictObject({ name: z.string().trim().min(1).max(100), unit: z.enum(['minutes','count','fact']) });
type Item = DatabaseState['checklistItems'][number];

function itemById(state: DatabaseState, id: string): Item {
  const item = state.checklistItems.find(item => item.id === id);
  if (!item) throw notFound();
  return item;
}
function editable(item: Item, actor: { id: string; role: string }) {
  return actor.role === 'admin' || (item.owner === actor.id && item.members.every(id => id === actor.id));
}

function ensureUnique(state: DatabaseState, fields: z.infer<typeof definition>, except?: string) {
  const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase().replaceAll('ё', 'е');
  if (state.checklistItems.some(item => item.id !== except && item.unit === fields.unit && key(item.name) === key(fields.name)))
    throw new HttpError(409, 'ITEM_EXISTS', 'Такая позиция уже есть. Выберите её в общем списке.');
}

export function checklistRouter(repo: Repository) {
  const router = Router();
  router.get('/', async (req, res) => {
    const actor = req.user!;
    const month = monthSchema.parse(req.query.month);
    const data = await repo.read(state => ({
      items: state.checklistItems.map(item => ({
        id: item.id, name: item.name, unit: item.unit, count: item.members.length,
        priority: item.priorities?.some(p => p.user === actor.id && p.month === month) ?? false,
        mine: item.members.includes(actor.id), editable: editable(item, actor),
      })).sort((a,b) => b.count - a.count || a.name.localeCompare(b.name, 'ru') || a.id.localeCompare(b.id)),
      marks: state.checklistMarks.filter(mark => mark.user === actor.id && mark.date.startsWith(month + '-'))
        .map(({ item, date, value }) => ({ item, date, value })),
    }));
    res.json({ data });
  });
  router.post('/', async (req, res) => {
    const fields = definition.parse(req.body);
    const id = randomUUID();
    const owner = req.user!.id;
    await repo.write(state => {
      ensureUnique(state, fields);
      state.checklistItems.push({ id, owner, members: [owner], ...fields });
    });
    res.status(201).json({ data: { id } });
  });
  router.put('/:id', async (req, res) => {
    const fields = definition.parse(req.body);
    await repo.write(state => {
      const item = itemById(state, req.params.id);
      if (!editable(item, req.user!)) throw forbidden();
      if (fields.unit !== item.unit && state.checklistMarks.some(mark => mark.item === item.id))
        throw new HttpError(409, 'UNIT_IN_USE', 'После первой отметки единицу измерения менять нельзя.');
      ensureUnique(state, fields, item.id);
      Object.assign(item, fields);
    });
    res.sendStatus(204);
  });
  router.put('/:id/membership', async (req, res) => {
    await repo.write(state => {
      const item = itemById(state, req.params.id);
      if (!item.members.includes(req.user!.id)) item.members.push(req.user!.id);
    });
    res.sendStatus(204);
  });
  router.delete('/:id/membership', async (req, res) => {
    const user = req.user!.id;
    await repo.write(state => {
      const item = itemById(state, req.params.id);
      item.members = item.members.filter(id => id !== user);
    });
    res.sendStatus(204);
  });
  router.put('/:id/priority/:month', async (req, res) => {
    const month = monthSchema.parse(req.params.month);
    const user = req.user!.id;
    const { priority } = z.strictObject({ priority: z.boolean() }).parse(req.body);
    await repo.write(state => {
      const item = itemById(state, req.params.id);
      if (!item.members.includes(user)) throw forbidden();
      item.priorities = (item.priorities ?? []).filter(p => p.user !== user || p.month !== month);
      if (priority) item.priorities.push({ user, month });
    });
    res.sendStatus(204);
  });
  router.put('/:id/marks/:date', async (req, res) => {
    const date = z.iso.date().parse(req.params.date);
    const user = req.user!.id;
    await repo.write(state => {
      const item = itemById(state, req.params.id);
      if (!item.members.includes(user)) throw forbidden();
      const schema = item.unit === 'fact' ? z.boolean() : z.number().int().nonnegative();
      const {value} = z.strictObject({value: schema.nullable()}).parse(req.body);
      const id = JSON.stringify([item.id, user, date]);
      state.checklistMarks = state.checklistMarks.filter(mark => mark.id !== id);
      if (value !== null) state.checklistMarks.push({ id, item: item.id, user, date, value });
    });
    res.sendStatus(204);
  });
  return router;
}
