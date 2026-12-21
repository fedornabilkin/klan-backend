import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from './config.js';
import type { DatabaseState, Repository } from './repository.js';
import type { AuthDependencies } from './auth.js';
import { HttpError } from './errors.js';
import { publicIdentity } from './community-reads.js';
import { teamMembership, activeTeamMembers } from './domain.js';
import { chatId, groupAddress, verifyGroup } from './telegram-groups.js';

const group = z.object({ id: chatId, title: z.string().trim().min(1).max(128) });
const input = z.object({
  revision: z.uuid().nullable(),
  membersOnly: z.boolean(),
  adminIds: z.array(z.string().min(1).max(128)).max(1000),
  groups: z.array(group).max(40),
}).refine(value => value.membersOnly || !value.groups.length, 'Для выбранных сообществ нужна проверка членства.');
export type SiteAccess = Omit<z.infer<typeof input>, 'revision'> & { revision: string };

function configuredGroups(policy: SiteAccess | undefined, config: Config) {
  return policy?.groups ?? (config.telegramGroupMembershipRequired !== false ? config.telegramGroups.map(id => ({id, title:id})) : []);
}

function checkRevision(policy: SiteAccess | undefined, revision: string | null) {
  if ((policy?.revision ?? null) !== revision) {
    throw new HttpError(409, 'SETTINGS_CHANGED', 'Другой администратор изменил настройки. Загрузите актуальный список.');
  }
}

function settingsView(state: DatabaseState, config: Config) {
  const policy = state.accessSettings.site;
  const ids = new Set(policy?.adminIds);
  const active = activeTeamMembers(state.entities);
  const admins = state.users.filter(user => ids.has(user.id)).map(user => publicIdentity(user, teamMembership(active, user.id)));
  const groups = configuredGroups(policy, config);
  return { revision: policy?.revision ?? null, membersOnly: policy?.membersOnly ?? config.telegramGroupMembershipRequired !== false, admins, groups };
}

export function accessSettingsRouter(repo: Repository, config: Config, bot: AuthDependencies, notify: () => void) {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/', async (_req, res) => {
    res.json({ data: await repo.read(state => settingsView(state, config)) });
  });
  router.post('/resolve', async (req, res) => {
    const { address } = z.object({ address:z.string().trim().min(1).max(1024) }).parse(req.body);
    res.json({ data: await verifyGroup(bot, groupAddress(address)) });
  });
  router.put('/', async (req, res) => {
    const values = input.parse(req.body);
    const current = await repo.read(state => {
      checkRevision(state.accessSettings.site, values.revision);
      return configuredGroups(state.accessSettings.site, config);
    });
    const existing = new Map(current.map(chat => [chat.id, chat]));
    const ids = [...new Set(values.groups.map(chat => chat.id))];
    // Check additions outside the write transaction, then guard against concurrent edits.
    const groups = await Promise.all(ids.map(id => existing.get(id) ?? verifyGroup(bot, id)));
    const data = await repo.write(state => {
      checkRevision(state.accessSettings.site, values.revision);
      const users = new Set(state.users.map(user => user.id));
      if (values.adminIds.some(id => !users.has(id))) throw new HttpError(400, 'UNKNOWN_USER', 'Один из выбранных участников больше не существует.');
      if (values.membersOnly && !values.groups.length && !Object.values(state.telegramUsers).some(id => values.adminIds.includes(id))) {
        throw new HttpError(400, 'NO_LOGIN_AVAILABLE', 'Чтобы ограничить вход только администраторами, выберите хотя бы одного участника с привязанным Telegram.');
      }
      state.accessSettings.site = { revision:randomUUID(), membersOnly:values.membersOnly, adminIds:[...new Set(values.adminIds)], groups };
      return settingsView(state, config);
    });
    notify();
    res.json({data});
  });
  return router;
}
