import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { createSeed } from './seed.js';
import { MemoryRepository } from './repository.js';
import type { Config } from './config.js';
import { hashToken } from './auth.js';
import type { Activity } from './shared/contracts.js';
import { accessForLevel } from './access.js';
import type { CommunityPage, DatabaseState } from './repository.js';

const config: Config = { port: 0, demo: true, production: false, origin: 'http://localhost:5173', telegramGroups: ['-1001'], botInternalSecret: 'app-tests-service-secret-'.repeat(2), adminTelegramIds: [], sessionTtlMs: 60_000, demoUserId: 'user-1', demoAccessLevel: 'admin' };
test('events keep organizer, seat limit and each attendee’s plans independent', async t => {
  const seed = createSeed();
  const member = seed.users[1]!;
  const token = 'c'.repeat(64);
  seed.telegramUsers['123456'] = member.id;
  seed.sessions[hashToken(token)] = { userId: member.id, source: 'telegram', expiresAt: new Date(Date.now() + 60000).toISOString() };
  const repo = new MemoryRepository(seed);
  const { app } = createApp(repo, { ...config, telegramGroupMembershipRequired: false });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const send = (method: string, path: string, body?: unknown, cookie = '') => fetch(base + path, {
    method, headers: { cookie, origin: config.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const login = await send('POST', '/auth/demo', {});
  const admin = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const memberSession = 'klan_session=' + token;
  const event = { title: 'Встреча', description: '', schedule: {
    start: new Date(Date.now() + 86400000).toISOString(), end: new Date(Date.now() + 90000000).toISOString(),
  } };
  const created = await send('POST', '/events', event, admin);
  assert.equal(created.status, 201);
  const { data } = await created.json();
  const path = '/events/' + data.publicId;
  const patch = (body: unknown) => send('PATCH', path, body, admin);
  const details = async () => (await (await send('GET', path + '?view=detail', undefined, memberSession)).json()).data;
  const plans = (body: unknown, cookie = memberSession) => send('PUT', path + '/items', body, cookie);
  assert.equal(data.author.id, seed.users[0]!.id);
  assert.ok(data.organizer == null && data.organizerUser == null && data.capacity == null);
  assert.deepEqual(data.participants, []);
  assert.equal((await patch({ organizer: { userId: 'missing-user' } })).status, 404);
  assert.equal((await patch({ organizer: { userId: member.id, name: 'Другое имя' } })).status, 400);
  assert.equal((await patch({ organizer: { userId: member.id }, capacity: 1 })).status, 200);
  assert.equal((await patch({ title: 'Открытая встреча' })).status, 200);
  const view = await details();
  assert.equal(view.people[view.organizerUser].id, member.id);
  assert.equal(view.people[view.author].id, seed.users[0]!.id);
  assert.equal(view.participants.length, 0);
  assert.equal((await plans({ items: [], comment: 'До записи' })).status, 403);
  assert.equal((await send('POST', path + '/join', {}, memberSession)).status, 200);
  assert.equal((await send('POST', path + '/join', {}, admin)).status, 409);
  const manual = await (await patch({ capacity: null, organizer: { name: '  Городской клуб  ' } })).json();
  assert.deepEqual(manual.data.organizer, { name: 'Городской клуб' });
  assert.equal(manual.data.organizerUser, undefined);
  assert.equal((await send('POST', path + '/join', {}, admin)).status, 200);
  assert.equal((await patch({ capacity: 1 })).status, 409);
  assert.equal((await patch({ organizer: null })).status, 200);
  assert.equal((await details()).organizerUser, undefined);
  const existing = seed.items[0]!;
  const note = 'Буду позже\nВозьму <термос>';
  const result = await plans({ items: [{ id: existing.id, name: existing.name, quantity: 2 }, { name: 'Дождевик Клана' }], comment: note });
  assert.equal(result.status, 200);
  const saved = await details();
  const mine = saved.participants.find((p: {user: number}) => saved.people[p.user].id === member.id);
  assert.equal(mine.comment, note);
  assert.equal(mine.items[0].quantity, 2);
  assert.equal(mine.items[1].quantity, 1);
  assert.ok(mine.items[1].id);
  assert.ok(saved.participants.some((p: {user: number; comment?: string}) => saved.people[p.user].id !== member.id && !p.comment));
  assert.equal((await plans({ items: [{ name: 'Не сохранять' }, { name: 'НЕ  СОХРАНЯТЬ' }], comment: '' })).status, 400);
  assert.ok(!(await repo.read(s => s.items.some(i => i.name === 'Не сохранять'))));
  assert.equal((await plans({ items: [], comment: 'я'.repeat(1001) })).status, 400);
  assert.equal((await plans({ items: [{ name: 'дождевик клана', quantity: 3 }] })).status, 200);
  const after = await repo.read(s => s.entities.find(e => e.id === data.id)!.participants.find(p => p.user.id === member.id)!);
  assert.equal(after.comment, note);
  assert.equal(after.items?.[0]?.id, mine.items[1].id);
  assert.equal((await plans({ items: [], comment: '' })).status, 200);
  const cleared = await details();
  const attendee = cleared.participants.find((p: {user: number}) => cleared.people[p.user].id === member.id);
  assert.deepEqual(attendee.items, []);
  assert.equal(attendee.comment, undefined);
});

test('shared pages coalesce reads, negotiate gzip, invalidate on writes and respect live access', async t => {
  const seed = createSeed();
  const member = seed.users[1]!;
  member.role = 'member';
  member.access = accessForLevel('member', 'telegram');
  const token = 'a'.repeat(64);
  seed.telegramUsers['123456'] = member.id;
  seed.sessions[hashToken(token)] = { userId: member.id, source: 'telegram', expiresAt: new Date(Date.now() + 60_000).toISOString() };
  seed.tags.push(...Array.from({ length: 80 }, (_, i) => ({ id: 'cache-' + i, name: 'Тестовый тег ' + i })));
  const draft = { ...seed.entities[0]!, id: 'private-team', type: 'teams' as const, status: 'draft' };
  seed.entities.push(draft);
  class CountingRepository extends MemoryRepository {
    reads = 0;
    readPage<T>(_page: CommunityPage, fn: (state: DatabaseState) => T) { this.reads++; return this.read(fn); }
  }
  const repo = new CountingRepository(seed);
  const { app } = createApp(repo, { ...config, telegramGroupMembershipRequired: false });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const login = await fetch(base + '/auth/demo', { method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json' }, body: '{}' });
  const admin = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const cookie = 'klan_session=' + token;
  const get = (path: string, session: string, encoding = 'identity') => fetch(base + path, { headers: { cookie: session, 'accept-encoding': encoding } });
  const [plain, zipped] = await Promise.all([get('/tags', cookie), get('/tags', cookie, 'gzip')]);
  assert.equal(repo.reads, 1);
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.match(zipped.headers.get('vary')!, /Accept-Encoding/i);
  assert.equal(zipped.headers.get('cache-control'), 'no-store');
  const tags = await plain.json();
  assert.deepEqual(tags, await zipped.json());
  const brotli = await get('/tags', cookie, 'br');
  assert.equal(brotli.headers.get('content-encoding'), 'br');
  assert.deepEqual(tags, await brotli.json());
  const challenge = seed.entities.find(entity => entity.type === 'challenges')!;
  await repo.write(state => { state.entities.push({ ...challenge, publicId: undefined, id: 'draft-challenge', status: 'draft' }); });
  const detail = (id: string, session: string) => get('/challenges/' + id + '?view=detail', session);
  assert.equal((await (await detail('draft-challenge', admin)).json()).data.id, 'draft-challenge');
  assert.equal((await detail('draft-challenge', cookie)).status, 404);
  assert.equal((await (await detail(challenge.id, admin)).json()).data.id, challenge.id);
  const teamIds = async (session: string) => (await (await get('/stats', session)).json()).data.teams.map((team: {id: string}) => team.id);
  const draftId = await repo.read(s => s.entities.find(e => e.id === draft.id)!.publicId);
  assert.equal((await get(`/teams/${draftId}?view=detail`,cookie)).status,404);
  const visibleCards = (await (await get('/teams?view=cards&limit=30',cookie)).json()).data;
  assert.ok(visibleCards.length && visibleCards.every((row: {id:string;publicId:number;participants?:unknown;participantCount:number}) =>
    row.id !== draft.id && row.publicId > 0 && Number.isInteger(row.participantCount) && row.participants === undefined));
  assert.ok((await teamIds(admin)).includes(draft.id));
  assert.ok(!(await teamIds(cookie)).includes(draft.id));
  await repo.write(state => { state.tags.push({ id: 'updated', name: 'Добавлен' }); });
  assert.ok((await (await get('/tags', cookie)).json()).data.some((tag: {id: string}) => tag.id === 'updated'));
  await repo.write(state => { delete state.sessions[hashToken(token)]; });
  assert.equal((await get('/tags', cookie)).status, 401);
});
test('API auth, CSRF, catalog writes, profile, admin CRUD, errors, export and filters', async t => {
  const repo = new MemoryRepository(createSeed());
  const activities: Activity[] = [];
  const { app } = createApp(repo, config, message => { if (message.type === 'activity') activities.push(message.data); }, {
    telegramRequest: async <T>() => ({ status: 'member' }) as T,
  });
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  assert.equal((await fetch(`${base}/users`)).status, 401);
  assert.equal((await fetch(`${base}/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' })).status, 403);
  const login = await fetch(`${base}/auth/demo`, { method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const headers = { cookie, origin: config.origin, 'content-type': 'application/json' };
  const members = await fetch(`${base}/users?limit=5&page=2&sort=name`, { headers });
  assert.equal(members.status, 200); const memberBody = await members.json(); assert.equal(memberBody.meta.total, 24); assert.equal(memberBody.data.length, 5);
  assert.equal((await fetch(`${base}/users?limit=oops`, { headers })).status, 400);
  const tags = await fetch(`${base}/tags`, { method: 'POST', headers, body: JSON.stringify({ name: 'Тестовый интерес' }) }); assert.equal(tags.status, 201);
  const tag = (await tags.json()).data;
  const profile = await fetch(`${base}/users/me`, { method: 'PATCH', headers, body: JSON.stringify({ bio: 'Обновлено', tags: [tag] }) }); assert.equal(profile.status, 200);
  assert.equal((await profile.json()).data.tags[0].name, 'Тестовый интерес');
  assert.equal((await fetch(`${base}/users/me`, { method: 'PATCH', headers, body: JSON.stringify({ role: 'admin' }) })).status, 400);
  const created = await fetch(`${base}/news`, { method: 'POST', headers, body: JSON.stringify({ title: 'Новость', description: 'Описание', category: 'community' }) }); assert.equal(created.status, 201);
  const entity = (await created.json()).data;
  assert.equal((await fetch(`${base}/news/${entity.id}`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/news/${entity.id}`, { method: 'DELETE', headers })).status, 200);
  assert.equal((await fetch(`${base}/news/${entity.id}`, { headers })).status, 404);
  const draftResponse = await fetch(`${base}/news`, { method: 'POST', headers, body: JSON.stringify({ title: 'Закрытый черновик', description: 'Не публиковать', status: 'draft' }) });
  const draft = (await draftResponse.json()).data;
  const memberToken = 'b'.repeat(64);
  await repo.write(state => { state.telegramUsers['12345'] = 'user-2'; state.sessions[hashToken(memberToken)] = { userId: 'user-2', expiresAt: new Date(Date.now() + 60000).toISOString(), source: 'telegram' }; });
  const memberHeaders = { ...headers, cookie: `klan_session=${memberToken}` };
  assert.equal((await fetch(`${base}/news/${draft.id}`, { headers: memberHeaders })).status, 404);
  const memberNews = await (await fetch(`${base}/news`, { headers: memberHeaders })).json();
  assert.ok(!memberNews.data.some((item: { id: string }) => item.id === draft.id));
  assert.ok(!activities.some(activity => activity.target?.path === `/news/${draft.id}`));
  assert.equal((await fetch(`${base}/news/${draft.id}`, { method: 'DELETE', headers })).status, 200);
  const memberActivity = await (await fetch(`${base}/activity`, { headers: memberHeaders })).json();
  assert.ok(!memberActivity.data.some((activity: Activity) => activity.target?.path === `/news/${draft.id}`));
  const memberDashboard = await (await fetch(`${base}/dashboard`, { headers: memberHeaders })).json();
  assert.ok(!memberDashboard.data.activity.some((activity: Activity) => activity.target?.path === `/news/${draft.id}`));
  const exported = await (await fetch(`${base}/users/me/export`, { headers })).json(); assert.equal(exported.data.profile.bio, 'Обновлено'); assert.equal(exported.data.profile.role, undefined);
  assert.equal((await fetch(`${base}/users/me/import`, { method: 'POST', headers, body: JSON.stringify({ profile: { bio: 'Импорт', role: 'admin' } }) })).status, 400);
  const geography = await (await fetch(`${base}/geography`, { headers })).json(); assert.equal(geography.data.reduce((sum: number, city: { count: number }) => sum + city.count, 0), 24);
  assert.equal((await fetch(`${base}/dashboard`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/stats`, { headers })).status, 200);
  await fetch(`${base}/auth/logout`, { method: 'POST', headers, body: '{}' });
  assert.equal((await fetch(`${base}/users`, { headers })).status, 401);
});

test('Numeric profile deletion preserves ownership checks and the public ID high-water mark', async t => {
  const initial = createSeed();
  initial.users[0]!.publicId = 1;
  initial.users[1]!.publicId = 2;
  initial.userPublicIds.highWater = 20;
  const repo = new MemoryRepository(initial);
  const { app } = createApp(repo, config);
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const login = await fetch(`${base}/auth/demo`, { method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.getSetCookie()[0]!.split(';')[0]!, origin: config.origin, 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/users/1`, { method: 'DELETE', headers })).status, 409);
  assert.equal((await fetch(`${base}/users/2`, { method: 'DELETE', headers })).status, 200);
  const state = await repo.read(value => value);
  assert.ok(state.users.some(user => user.id === 'user-1'));
  assert.ok(!state.users.some(user => user.id === 'user-2'));
  assert.equal(state.userPublicIds.highWater, 20 + initial.users.length - 2);
});

test('geography omits missing coordinates and empty city names without dropping users from totals', async t => {
  const initial = createSeed();
  initial.users = initial.users.slice(0, 3);
  initial.entities = [];
  initial.users[0]!.location = { city: '  ', country: '', lat: 0, lng: 0 };
  initial.users[1]!.location = { city: 'Город без координат', country: '', lat: null, lng: null };
  initial.users[2]!.location = { city: 'Москва', country: 'Россия', lat: 55.75, lng: 37.6 };
  const { app } = createApp(new MemoryRepository(initial), config);
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const login = await fetch(`${base}/auth/demo`, { method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.getSetCookie()[0]!.split(';')[0]! };
  const geography = await (await fetch(`${base}/geography`, { headers })).json();
  assert.equal(geography.data.length, 1);
  assert.equal(geography.data[0].city, 'Москва');
  assert.equal(geography.data[0].count, 1);
  const dashboard = await (await fetch(`${base}/dashboard`, { headers })).json();
  assert.equal(dashboard.data.stats.users, 3);
  assert.equal(dashboard.data.stats.cities, 1);
  const stats = await (await fetch(`${base}/stats`, { headers })).json();
  assert.equal(stats.data.users, 3);
  assert.equal(stats.data.cities.length, 2);
  assert.ok(stats.data.cities.every((city: { name: string }) => city.name.trim()));
  const users = await (await fetch(`${base}/users`, { headers })).json();
  assert.equal(users.meta.total, 3);
});

async function personalSession(t: import('node:test').TestContext) {
  const seed = createSeed();
  const actors = seed.users.slice(1, 3);
  const tokens = ['d'.repeat(64), 'e'.repeat(64)];
  actors.forEach((actor, i) => {
    seed.telegramUsers[String(800 + i)] = actor.id;
    seed.sessions[hashToken(tokens[i]!)] = { userId: actor.id, source: 'telegram', expiresAt: new Date(Date.now()+60000).toISOString() };
  });
  const {app} = createApp(new MemoryRepository(seed), {...config, telegramGroupMembershipRequired:false});
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const send = (actor: string, method: string, path: string, body?: unknown) => fetch(base + path, {
    method, headers: { cookie: actor, origin: config.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const owner = 'klan_session=' + tokens[0], other = 'klan_session=' + tokens[1];
  const admin = (await send('', 'POST', '/auth/demo', {})).headers.getSetCookie()[0]!.split(';')[0]!;
  return { send, owner, other, admin, actors };
}

test('voice notes accept up to 5000 Unicode characters without silent truncation', async t => {
  const { send, owner } = await personalSession(t);
  const text = 'я'.repeat(4999) + '🏆';
  const accepted = await send(owner, 'POST', '/notes', { text });
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).data.text, text);
  assert.equal((await send(owner, 'POST', '/notes', { text: text + 'а' })).status, 400);
  const list = (await (await send(owner, 'GET', '/notes')).json()).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].text, text);
});

test('voice notes are private, newest first and only the owner can change status', async t => {
  const { send, owner, other, admin } = await personalSession(t);
  const list = async (actor: string) => (await (await send(actor, 'GET', '/notes')).json()).data;
  assert.equal((await send(owner, 'POST', '/notes', { text: ' ' })).status, 400);
  const first = (await (await send(owner, 'POST', '/notes', { text: ' Первое ' })).json()).data;
  assert.equal(first.status, 'active');
  assert.equal(first.text, 'Первое');
  const second = (await (await send(owner, 'POST', '/notes', { text: 'Второе' })).json()).data;
  assert.deepEqual(await list(owner), [second, first]);
  const path = '/notes/' + first.id + '/status';
  for (const actor of [other, admin]) {
    assert.deepEqual(await list(actor), []);
    assert.equal((await send(actor, 'PUT', path, { status: 'archive' })).status, 404);
  }
  assert.equal((await send(owner, 'PUT', path, { status: 'archive', text: 'Замена' })).status, 400);
  for (const status of ['archive', 'active']) {
    assert.equal((await send(owner, 'PUT', path, { status })).status, 200);
    assert.deepEqual(await list(owner), [second, { ...first, status }]);
  }
});

test('shared checklist definitions require an admin and daily marks remain personal', async t => {
  const { send, owner, other, admin, actors } = await personalSession(t);
  const fields = {name:'Чтение', unit:'minutes'};
  const result = await send(owner, 'POST', '/checklist', fields);
  assert.equal(result.status, 201);
  const path = '/checklist/' + (await result.json()).data.id;
  const day = path + '/marks/2026-10-05';
  assert.equal((await send(other,'PUT',day,{value:5})).status,403);
  assert.equal((await send(owner,'PUT',path,fields)).status,204);
  for (let i=0; i<2; i++) assert.equal((await send(other,'PUT',path+'/membership',{})).status,204);
  for (const member of [owner, other]) assert.equal((await send(member,'PUT',path,fields)).status,403);
  assert.equal((await send(admin,'PUT',path,{...fields,name:'Книги'})).status,204);
  assert.equal((await send(owner,'PUT',day,{value:45})).status,204);
  assert.equal((await send(other,'PUT',day,{value:0})).status,204);
  assert.equal((await send(other,'PUT',day,{value:8,user:actors[0]!.id})).status,400);
  const list = async (actor: string) => (await (await send(actor,'GET','/checklist?month=2026-10')).json()).data;
  assert.equal((await list(owner)).marks[0].value,45);
  assert.equal((await list(other)).marks[0].value,0);
  assert.equal((await list(other)).items[0].count,2);
  assert.equal((await send(admin,'PUT',path,{...fields,unit:'fact'})).status,409);
  assert.equal((await send(other,'PUT',day,{value:null})).status,204);
  assert.equal((await list(other)).marks.length,0);
  const priority = path + '/priority/2026-10';
  assert.equal((await send(owner, 'PUT', priority, { priority: true })).status, 204);
  assert.equal((await list(owner)).items[0].priority, true);
  assert.equal((await list(other)).items[0].priority, false);
  const november = await send(owner, 'GET', '/checklist?month=2026-11');
  assert.equal((await november.json()).data.items[0].priority, false);
  assert.equal((await send(owner, 'DELETE', path + '/membership')).status, 204);
  assert.equal((await list(owner)).items[0].mine, false);
  assert.equal((await list(other)).items[0].count, 1);
  assert.equal((await send(owner, 'PUT', priority, { priority: true })).status, 403);
  assert.equal((await send(owner, 'PUT', path, fields)).status, 403);
  assert.equal((await send(owner, 'PUT', path + '/membership', {})).status, 204);
  assert.equal((await send(owner, 'PUT', priority, { priority: false })).status, 204);
  assert.equal((await list(owner)).items[0].priority, false);
  assert.equal((await send(owner, 'POST', '/checklist', {...fields, name: ' книги '})).status, 409);
  assert.equal((await list(owner)).marks.length,1);
});

test('day snapshot isolates activities and slots even from admins and supports backfill', async t => {
  const { send, owner, other, admin } = await personalSession(t);
  const day = '/snapshot/2025-01-03';
  const previous = '/snapshot/2025-01-02';
  const get = async (actor: string, path = day) => (await (await send(actor, 'GET', path)).json()).data;
  const entry = { slot: 0, offset: -180, item: { name: 'Чтение', killer: false } };
  const created = await send(owner, 'PUT', day, entry);
  assert.equal(created.status, 200);
  const { items, slots } = await get(owner);
  const id = items[0].id;
  assert.deepEqual(slots, { 0: id });
  const tag = '/snapshot/items/' + id + '/killer';
  for (const actor of [other, admin]) {
    assert.deepEqual(await get(actor), { items: [], slots: {} });
    assert.equal((await send(actor, 'PUT', day, { ...entry, item: id })).status, 404);
    assert.equal((await send(actor, 'PUT', tag, { killer: true })).status, 404);
  }
  assert.equal((await send(owner, 'PUT', day, entry)).status, 409);
  assert.equal((await send(owner, 'PUT', day, { ...entry, slot: 96 })).status, 400);
  assert.equal((await send(owner, 'PUT', '/snapshot/2999-01-01', entry)).status, 400);
  assert.equal((await send(owner, 'PUT', previous, { ...entry, item: id, slot: 95 })).status, 200);
  assert.equal((await send(owner, 'PUT', tag, { killer: true })).status, 200);
  assert.equal((await get(owner, previous)).items[0].killer, true);
  assert.equal((await send(owner, 'PUT', day, { ...entry, item: null })).status, 200);
  assert.deepEqual((await get(owner)).slots, {});
  assert.deepEqual((await get(owner, previous)).slots, { 95: id });
});
