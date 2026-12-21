import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { MemoryRepository, type Repository } from './repository.js';
import { createSeed } from './seed.js';
import { hashToken } from './auth.js';
import type { Config } from './config.js';

const config: Config = { port: 0, demo: false, production: false, origin: 'http://localhost:5173',
  botInternalSecret: 'admin-tests-service-secret-'.repeat(2), telegramGroups: ['-1001', '-1002', '-1003'],
  telegramGroupLevels: { '-1001': 'member', '-1002': 'moderator', '-1003': 'admin' },
  adminTelegramIds: [], sessionTtlMs: 60000 };

test('catalog and analytics HTTP routes enforce group capabilities and preserve references', async t => {
  const repo = new MemoryRepository(createSeed());
  const tokens = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  await repo.write(state => {
    for (let index = 0; index < 3; index++) {
      state.telegramUsers[String(index + 1)] = `user-${index + 1}`;
      state.sessions[hashToken(tokens[index]!)] = { userId: `user-${index + 1}`, expiresAt: new Date(Date.now() + 60000).toISOString() };
    }
  });
  const { app } = createApp(repo, config, undefined, {
    botId: () => 99000,
    async telegramRequest<T>(method: string, payload: object) {
      if (method === 'getChat') return {id:-10088, type:'channel', title:'Новости Клана'} as T;
      const { chat_id, user_id } = payload as { chat_id: string; user_id: number };
      if (user_id === 99000 && chat_id === '-10088') return { status:'administrator' } as T;
      const group = ({ '1': '-1003', '2': '-1001', '3': '-1002' } as Record<string, string>)[String(user_id)];
      return { status: chat_id === group ? 'member' : 'left' } as T;
    },
  }, () => ['user-1', 'user-2']);
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const headers = (index: number) => ({ cookie: `klan_session=${tokens[index]}`, origin: config.origin, 'content-type': 'application/json' });
  const request = (path: string, index: number, method = 'GET', body?: object) => fetch(`${base}${path}`, {
    method, headers: headers(index), ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal((await fetch(`${base}/admin/analytics/community`)).status, 401);
  assert.equal((await request('/admin/analytics/community', 1)).status, 403);
  assert.equal((await request('/admin/catalogs/tags', 1)).status, 403);
  assert.equal((await request('/admin/analytics/community', 2)).status, 403);
  assert.equal((await request('/admin/analytics/community', 0)).status, 200);
  for (const resource of ['sessions', 'deletion-preview']) {
    const path = '/admin/users/user-2/' + resource;
    for (const role of [1, 2]) assert.equal((await request(path, role)).status, 403);
    assert.equal((await request(path, 0)).status, 200);
    assert.equal((await request('/admin/users/missing/' + resource, 0)).status, 404);
  }
  assert.equal((await request('/admin/users/user-1/deletion-preview', 0)).status, 409);
  assert.equal((await request('/users/user-1', 0, 'DELETE')).status, 409);
  for (const role of [1, 2]) {
    assert.equal((await request('/admin/profile-claims', role)).status,403);
    assert.equal((await request('/admin/profile-claims/test', role, 'POST', {approve:true})).status,403);
    for (const target of ['all', 'a'.repeat(64)]) {
      assert.equal((await request('/admin/users/user-1/sessions/' + target, role, 'DELETE')).status, 403);
    }
  }
  const bookInput = {title: 'Книга участника', description: 'Рекомендация', bookAuthor:'Автор книги'};
  assert.equal((await fetch(base+'/books', {method:'POST', headers:{origin:config.origin,'content-type':'application/json'}, body:JSON.stringify(bookInput)})).status, 401);
  const published = await request('/books', 1, 'POST', bookInput);
  assert.equal(published.status, 201);
  const book = (await published.json()).data;
  assert.equal(book.status, 'published');
  const bookDetail = (await (await request(`/books/${book.publicId}`, 0)).json()).data;
  assert.equal(bookDetail.author.id, 'user-2');
  assert.equal(bookDetail.bookAuthor, bookInput.bookAuthor);
  assert.equal((await request(`/books/${book.publicId}`, 0, 'PATCH', {bookAuthor:'Новый писатель'})).status, 200);
  const bookCards = (await (await request('/books?view=cards&q='+encodeURIComponent('писатель'), 1)).json()).data;
  assert.equal(bookCards[0].bookAuthor, 'Новый писатель');
  assert.ok(Number.isFinite(Date.parse(bookDetail.createdAt)));
  assert.equal((await request('/books', 1, 'POST', {...bookInput, status:'draft'})).status, 403);
  assert.equal((await request(`/books/${book.publicId}`, 1, 'PATCH', {title:'Правка'})).status, 403);
  assert.equal((await request(`/books/${book.publicId}`, 1, 'DELETE')).status, 403);
  assert.equal((await request('/books', 0, 'POST', {...bookInput, status:'draft'})).status, 201);
  assert.equal((await request('/news', 1, 'POST', bookInput)).status, 403);
  const today = new Date().toISOString().slice(0, 10);
  const dayResult = await request('/challenges/challenge-1/results?view=day', 1, 'PUT', {date:today, value:0});
  assert.equal(dayResult.status, 200);
  assert.deepEqual((await dayResult.json()).data, {date:today,value:0});
  for (const role of [0, 1, 2]) {
    const content = 'Описание одной задачи '.repeat(20);
    const created = await request('/feedback', role, 'POST', {
      title:'Подсказка для заметок', category:'Заметки', content,
      ...(role !== 1 && {status:'closed'}),
    });
    assert.equal(created.status, 201);
    const entry = (await created.json()).data;
    assert.equal(entry.status, 'open');
    assert.equal(entry.category, 'Заметки');
    assert.equal(entry.description, '');
    assert.deepEqual(entry.tags, []);
    const detail = (await (await request('/feedback/'+entry.publicId, role)).json()).data;
    assert.equal(detail.content, content);
    const list = (await (await request('/feedback?view=cards', role)).json()).data;
    assert.equal(list.find((item: {id:string}) => item.id === entry.id).description, content.slice(0, 240));
  }
  const feedback = '/feedback/feedback-2';
  const original = (await (await request(feedback, 1)).json()).data;
  assert.deepEqual(original.likes, { count: 0, liked: false });
  for (const role of [1, 2]) assert.equal((await request(feedback, role, 'PATCH', {status:'closed'})).status, 403);
  const changed = (await (await request(feedback, 0, 'PATCH', {status:'resolved'})).json()).data;
  assert.equal(changed.status, 'resolved');
  assert.equal(changed.createdAt, original.createdAt);
  assert.equal(changed.description, original.description);
  assert.equal((await request(feedback, 0, 'PATCH', {status:'published'})).status, 400);
  const vote = (index: number, liked: boolean) => request(`/feedback/${original.publicId}/like`, index, 'PUT', {liked});
  const repeated = await Promise.all([vote(1,true),vote(1,true)]);
  for (const response of repeated) assert.deepEqual((await response.json()).data,{count:1,liked:true});
  assert.deepEqual((await (await vote(0,true)).json()).data,{count:2,liked:true});
  assert.deepEqual((await (await request(feedback,2)).json()).data.likes,{count:2,liked:false});
  const cards = (await (await request('/feedback?view=cards',1)).json()).data;
  assert.deepEqual(cards.find((card: {id:string}) => card.id === original.id).likes,{count:2,liked:true});
  assert.deepEqual((await (await vote(1,false)).json()).data,{count:1,liked:false});
  assert.deepEqual((await (await vote(1,false)).json()).data,{count:1,liked:false});
  assert.equal((await request('/news/news-1/like',1,'PUT',{liked:true})).status,404);
  assert.equal((await request('/books/book-1/like',1,'PUT',{liked:true})).status,404);
  assert.equal((await request('/feedback/missing/like',1,'PUT',{liked:true})).status,404);
  assert.equal((await request(feedback+'/like',1,'PUT',{liked:'yes'})).status,400);
  assert.equal((await fetch(base + '/admin/users?missing=telegram')).status, 401);
  for (const role of [1, 2]) assert.equal((await request('/admin/users?missing=telegram', role)).status, 403);
  assert.equal((await request('/admin/users?missing=unknown', 0)).status, 400);
  const memberCards = await (await request('/admin/users?limit=100', 0)).json();
  assert.equal(memberCards.data.find((u: {id:string}) => u.id === 'user-2').telegramLinked, true);
  assert.equal(memberCards.data.find((u: {id:string}) => u.id === 'user-4').telegramLinked, false);
  for (const role of [0, 1, 2]) {
    const regular = await (await request('/users?view=cards&limit=100', role)).json();
    assert.ok(regular.data.every((u: object) => !('telegramLinked' in u)));
  }
  const unlinked = await (await request('/admin/users?missing=telegram&limit=2&page=2', 0)).json();
  assert.equal(unlinked.meta.total, 21);
  assert.equal(unlinked.data.length, 2);
  assert.ok(unlinked.data.every((u: { telegramLinked:boolean }) => u.telegramLinked === false));
  assert.ok(unlinked.data.every((u: { id: string }) => !['user-1', 'user-2', 'user-3'].includes(u.id)));
  const otherTeam = await repo.read(s => s.entities.find(e => e.type === 'teams' && e.status === 'active' && !e.participants.some(p => p.user.id === 'user-2'))!.id);
  assert.equal((await request(`/teams/${otherTeam}/join`, 1, 'DELETE')).status, 200);
  assert.equal(await repo.read(s => s.activities.some(a => a.actor.id === 'user-2' && a.action === 'отменил участие')), false);
  assert.equal((await request('/admin/analytics/community?from=2026-02-30', 0)).status, 400);
  assert.equal((await request('/admin/analytics/members/missing', 0)).status, 404);
  const members = await request('/admin/analytics/members?limit=5&page=2', 0);
  assert.equal(members.status, 200); assert.equal((await members.json()).data.length, 5);
  assert.equal((await fetch(base + '/presence/users')).status,401);
  const online = await (await request('/presence/users?page=2&limit=1',1)).json();
  assert.equal(online.meta.total,2); assert.equal(online.data[0].id,'user-2'); assert.ok(!('username' in online.data[0]));
  const geo = '/location-catalog/countries';
  assert.equal((await request(geo,1,'POST',{code:'ZZ',name:'Страна'})).status,403);
  assert.equal((await request(geo,0,'POST',{code:'ZZ',name:'Страна'})).status,201);
  assert.equal((await request(geo+'/ZZ',1,'PATCH',{code:'ZZ',name:'Имя'})).status,403);
  assert.equal((await request(geo+'/ZZ/cities',0,'POST',{name:'Маяк',region:'',lat:0,lng:0})).status,201);
  const places = await (await request('/location-catalog/cities?country=ZZ',1)).json();
  assert.equal(places.data[0].name,'Маяк'); assert.equal(places.data[0].lat,0);
  const created = await request('/admin/catalogs/tags', 2, 'POST', { name: '  QA   tag  ' });
  assert.equal(created.status, 201);
  const tag = (await created.json()).data;
  assert.equal(tag.name, 'QA tag');
  assert.equal((await request('/admin/catalogs/tags', 0, 'POST', { name: 'qa tag' })).status, 409);
  assert.equal((await request('/users/me', 1, 'PATCH', { tags: [tag] })).status, 200);
  const renamed = await request(`/admin/catalogs/tags/${tag.id}`, 2, 'PATCH', { name: 'Renamed tag' });
  assert.equal(renamed.status, 200);
  const profile = await (await request('/users/me', 1)).json();
  assert.equal(profile.data.tags[0].name, 'Renamed tag');
  assert.equal((await request(`/admin/catalogs/tags/${tag.id}`, 0, 'DELETE')).status, 409);
  assert.equal((await request('/users/me', 1, 'PATCH', { tags: [] })).status, 200);
  assert.equal((await request(`/admin/catalogs/tags/${tag.id}`, 2, 'DELETE')).status, 200);
  assert.equal((await request('/users/user-2', 2, 'PATCH', { bio: 'Unauthorized' })).status, 403);
  assert.equal((await request('/users/user-2', 2, 'DELETE')).status, 403);
  const draftResponse = await request('/news', 2, 'POST', { title: 'Moderator draft', description: 'Private until published', status: 'draft' });
  assert.equal(draftResponse.status, 201);
  const draft = (await draftResponse.json()).data;
  assert.equal((await request(`/news/${draft.id}`, 2)).status, 200);
  assert.equal((await request(`/news/${draft.id}`, 1)).status, 404);
  assert.equal((await request(`/news/${draft.id}`, 1, 'PATCH', {title:'Правка'})).status, 404);
  const challengeDraft = await request('/challenges', 2, 'POST', {title:'Черновик',description:'Расписание',status:'draft',
    schedule:{start:today+'T00:00:00Z',end:today+'T23:59:59Z'},goal:{target:10,unit:'раз'}});
  assert.equal(challengeDraft.status,201);
  const challengePath = '/challenges/' + (await challengeDraft.json()).data.publicId;
  assert.equal((await request(challengePath + '/join', 1, 'POST', {})).status,404);
  assert.equal((await request(challengePath + '/results', 1, 'PUT', {date:today,value:1})).status,404);
  assert.equal((await request(challengePath + '/join', 2, 'POST', {})).status,409);
  assert.equal((await request(`/news/${draft.id}`, 2, 'DELETE')).status, 200);
  const path = '/admin/access';
  assert.equal((await fetch(base + path)).status, 401);
  const old = (await (await request(path, 0)).json()).data;
  assert.deepEqual(old.groups.map((g:{id:string}) => g.id), config.telegramGroups);
  const values = {revision:null, membersOnly:true, adminIds:['user-2'], groups:[{id:'-10088',title:'Новости Клана'}]};
  for (const role of [1,2]) {
    for (const [url, method, body] of [[path,'GET',undefined],[path,'PUT',values],[path+'/resolve','POST',{address:'@test_channel'}]] as const)
      assert.equal((await request(url,role,method,body)).status,403);
  }
  assert.deepEqual((await (await request(path+'/resolve',0,'POST',{address:'https://t.me/test_channel'})).json()).data,values.groups[0]);
  assert.deepEqual((await (await request(path+'/resolve',0,'POST',{address:'https://t.me/test_channel/15/235'})).json()).data,values.groups[0]);
  assert.equal((await request(path+'/resolve',0,'POST',{address:'https://t.me/+invite'})).status,400);
  assert.equal((await request(path,0,'PUT',{...values,adminIds:['nonexistent']})).status,400);
  assert.equal((await request(path,0,'PUT',{...values,adminIds:[],groups:[]})).status,400);
  const saved = await request(path,0,'PUT',values);
  assert.equal(saved.status,200);
  assert.deepEqual((await saved.json()).data.admins.map((u:{id:string}) => u.id),['user-2']);
  assert.equal((await request(path,1)).status,200);
  assert.equal((await request(path,1,'PUT',values)).status,409);
  assert.equal((await request(path,0)).status,401);
});

test('health reports database unavailability instead of a false healthy state', async t => {
  const memory = new MemoryRepository();
  let probes = 0;
  const repo: Repository = { read: memory.read.bind(memory), write: memory.write.bind(memory), likeSummaries: memory.likeSummaries.bind(memory), close: memory.close.bind(memory), ping: async () => { probes++; throw new Error('database offline'); } };
  const { app } = createApp(repo, config);
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const health = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`);
  for (const response of await Promise.all([health(), health()])) {
    assert.equal(response.status, 503); assert.equal((await response.json()).data.status, 'unavailable');
  }
  assert.equal(probes, 1);
});

test('admin ends one or all sessions for another profile only, then connected clients are notified', async t => {
  const state = createSeed();
  const [admin, member, other] = state.users;
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 60000).toISOString();
  const tokens = ['a', 'b', 'c', 'd', 'e'].map(value => value.repeat(64));
  const keys = tokens.map(hashToken);
  for (const [index, user] of [admin, member, member, other, admin].entries()) {
    state.sessions[keys[index]] = { userId:user.id, browser:'Browser ' + index, createdAt, lastActiveAt:createdAt, expiresAt };
  }
  state.sessions.expired = { userId:member.id, expiresAt:createdAt };
  state.telegramUsers = { '1':admin.id, '2':member.id, '3':other.id };
  const repo = new MemoryRepository(state);
  const closed: string[][] = [];
  const { app, auth } = createApp(repo, { ...config, adminTelegramIds:['1'], telegramGroupMembershipRequired:false },
    undefined, { now:() => now }, undefined, revoked => closed.push(revoked));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const request = (path: string, index = 0, method = 'GET', origin = config.origin) =>
    fetch(base + path, { method, headers: { origin, cookie:'klan_session=' + tokens[index] } });
  const end = (id: string, target: string, origin?: string) => request('/admin/users/' + id + '/sessions/' + target, 0, 'DELETE', origin);
  const sessions = async (id: string) => (await (await request('/admin/users/' + id + '/sessions')).json()).data.items;
  const publicId = await repo.read(s => String(s.users.find(user => user.id === member.id)!.publicId));
  const list = await sessions(publicId);
  assert.equal(list.length,2);
  const first = list.find((item:{browser:string}) => item.browser === 'Browser 1').id;
  const adminSession = (await sessions(admin.id))[1].id;
  assert.equal((await end(admin.id,'all')).status,403);
  assert.equal((await end(admin.id,adminSession)).status,403);
  assert.equal((await request('/auth/sessions/others',0,'DELETE')).status,403);
  assert.equal((await end(member.id,'all','https://invalid.example')).status,403);
  assert.equal((await end('missing','all')).status,404);
  assert.equal((await end(member.id,'others')).status,404);
  assert.equal((await end(other.id,first)).status,404);
  assert.equal((await end(member.id,keys[1])).status,404);
  assert.equal(closed.length,0);
  assert.equal((await end(publicId,first)).status,204);
  assert.deepEqual(closed,[[keys[1]]]);
  assert.equal((await request('/auth/me',1)).status,401);
  assert.equal((await request('/auth/me',2)).status,200);
  assert.equal((await end(member.id,first)).status,404);
  assert.equal((await sessions(member.id)).length,1);
  // A new session opened after the admin loaded the list must be revoked too.
  await repo.write(s => { s.sessions.another = { userId:member.id, createdAt, expiresAt }; });
  assert.equal((await end(member.id,'all')).status,204);
  assert.deepEqual(closed[1].sort(),[keys[2],'another','expired'].sort());
  assert.equal((await request('/auth/me',2)).status,401);
  assert.equal((await end(publicId,'all')).status,204);
  assert.equal(closed.length,2);
  await auth.flushSessionActivity();
  assert.deepEqual(await sessions(publicId),[]);
  for (const index of [0,3,4]) assert.equal((await request('/auth/me',index)).status,200);
  await repo.read(s => {
    assert.ok(s.users.some(user => user.id === member.id));
    assert.deepEqual(s.telegramUsers,state.telegramUsers);
    assert.deepEqual(Object.keys(s.sessions).sort(),[keys[0],keys[3],keys[4]].sort());
    assert.deepEqual(s.activities,state.activities);
  });
});
