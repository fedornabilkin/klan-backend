import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { HttpError, notFound } from './errors.js';
import type { DatabaseState, Repository } from './repository.js';

const selection = z.strictObject({
  slot: z.number().int().min(0).max(95),
  offset: z.number().int().min(-840).max(720),
  item: z.union([z.uuid(), z.null(), z.strictObject({
    name: z.string().trim().min(1).max(80).transform(s => s.replace(/\s+/g, ' ')),
    killer: z.boolean(),
  })]),
});

function snapshot(state: DatabaseState, owner: string, date: string) {
  return {
    items: state.dayItems.filter(i => i.owner === owner)
      .map(({ id, name, killer }) => ({ id, name, killer }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    slots: state.dayLogs.find(d => d.owner === owner && d.date === date)?.slots ?? {},
  };
}

export function snapshotRouter(repo: Repository) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/:date', async (req, res) => {
    const date = z.iso.date().parse(req.params.date);
    res.json({ data: await repo.read(state => snapshot(state, req.user!.id, date)) });
  });
  router.put('/:date', async (req, res) => {
    const owner = req.user!.id;
    const date = z.iso.date().parse(req.params.date);
    const { slot, item, offset } = selection.parse(req.body);
    // Offset follows Date.getTimezoneOffset(), in minutes west of UTC.
    if (Date.parse(date) + (slot * 15 + offset) * 60000 > Date.now())
      throw new HttpError(400, 'FUTURE_SLOT', 'Этот интервал ещё не начался.');
    const data = await repo.write(state => {
      let day = state.dayLogs.find(d => d.owner === owner && d.date === date);
      if (item === null) {
        if (day) delete day.slots[slot];
      } else {
        let id: string;
        if (typeof item === 'string') {
          if (!state.dayItems.some(i => i.owner === owner && i.id === item)) throw notFound();
          id = item;
        } else {
          if (state.dayItems.some(i => i.owner === owner && i.name.toLowerCase() === item.name.toLowerCase()))
            throw new HttpError(409, 'DUPLICATE', 'Занятие уже есть. Выберите его из списка.');
          id = randomUUID();
          state.dayItems.push({ id, owner, ...item });
        }
        if (!day) {
          day = { id: randomUUID(), owner, date, slots: {} };
          state.dayLogs.push(day);
        }
        day.slots[slot] = id;
      }
      return snapshot(state, owner, date);
    });
    res.json({ data });
  });
  router.put('/items/:id/killer', async (req, res) => {
    const { killer } = z.strictObject({ killer: z.boolean() }).parse(req.body);
    await repo.write(state => {
      const item = state.dayItems.find(i => i.owner === req.user!.id && i.id === req.params.id);
      if (!item) throw notFound();
      item.killer = killer;
    });
    res.json({ data: { killer } });
  });
  return router;
}
