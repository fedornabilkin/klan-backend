import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import { createAuth, hashToken, isTelegramMember, readCookie, type AuthDependencies } from './auth.js';
import { emptyState, MemoryRepository } from './repository.js';
import { readConfig, type Config } from './config.js';
import type { User } from './shared/contracts.js';
import { sessionIdleMs, sessionList } from './sessions.js';

const admin: User = {
  id: 'admin', name: 'Тестовый участник', role: 'admin', bio: '', initials: 'ТУ', color: '#f97316',
  location: { city: 'Москва', country: 'Россия', lat: 55.75, lng: 37.61 },
  tags: [], facts: [], interests: [], achievements: [], stats: { events: 0, challenges: 0, books: 0 },
  joinedAt: new Date().toISOString(),
};
const serviceSecret = 'test-service-secret-'.repeat(3);

async function fixture(overrides: Partial<Config> = {}, dependencies: AuthDependencies = {}) {
  const state = emptyState();
  state.users.push(admin);
  const repo = new MemoryRepository(state);
  const config: Config = {
    demo: true, production: false, port: 0, origin: 'http://localhost', telegramGroups: [], adminTelegramIds: [],
    demoUserId: admin.id, demoAccessLevel: 'admin',
    sessionTtlMs: 60_000, ...overrides,
  };
  const auth = createAuth(repo, config, undefined, { botUsername: () => 'test_bot', ...dependencies });
  const app = express();
  app.use(express.json());
  app.use('/api/auth', auth.router);
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status ?? 500).json({ error: { code: error.code, message: error.message } });
  };
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth`;
  return { repo, auth, base, close: () => { server.closeAllConnections(); return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); } };
}

const telegramMessageId = 42;

test('real requests renew the same browser cookie and the final request starts the seven-day idle period', async () => {
  const week = sessionIdleMs;
  const start = Date.UTC(2026,10,25);
  let time = start;
  const f = await fixture({sessionTtlMs:week}, {now:() => time});
  try {
    const login = await fetch(f.base + '/demo',{method:'POST'});
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    const key = hashToken(cookie.split('=')[1]!);
    const me = () => fetch(f.base + '/me',{headers:{cookie}});
    time += week - 60_000;
    const active = await me();
    assert.equal(active.status,200);
    const renewed = active.headers.getSetCookie()[0]!;
    assert.equal(renewed.split(';')[0],cookie);
    assert.match(renewed,/Max-Age=604800/);
    assert.match(renewed,/HttpOnly/);
    time += 120_000;
    assert.equal((await me()).status,200,'browser still works beyond its original expiry');
    const lastUse = time;
    assert.deepEqual(await f.repo.read(s => s.sessions[key]!.createdAt),new Date(start).toISOString());
    time = lastUse + week - 1;
    assert.ok(await f.auth.userFromCookie(cookie,false),'last request inside the five-minute batch is retained');
    time++;
    assert.equal((await me()).status,401,'even a connected WebSocket cannot keep the browser session alive');
    assert.equal(await f.repo.read(s => s.sessions[key]!.expiresAt),new Date(time).toISOString());
  } finally { await f.close(); }
});

test('successful Telegram login physically purges idle sessions at seven days and respects legacy expiry', async () => {
  const at = Date.UTC(2026,10,25), week = sessionIdleMs;
  const f = await fixture({demo:false,botInternalSecret:serviceSecret,telegramGroupMembershipRequired:false,sessionTtlMs:week},
    {now:() => at, ...memberTelegram});
  const stamp = (offset:number) => new Date(at + offset).toISOString();
  try {
    await f.repo.write(s => {
      s.telegramUsers['1234'] = admin.id;
      const base = {userId:admin.id,expiresAt:stamp(week)};
      s.sessions.boundary = {...base,lastActiveAt:stamp(-week)};
      s.sessions.older = {...base,lastActiveAt:stamp(-week - 1)};
      s.sessions.legacyCreated = {...base,createdAt:stamp(-week)};
      s.sessions.legacyFirstSeen = {...base,firstSeenAt:stamp(-week)};
      s.sessions.legacyExpired = {...base,expiresAt:stamp(0)};
      s.sessions.legacyLive = {...base,expiresAt:stamp(60_000)};
      s.sessions.recent = {...base,createdAt:stamp(-3*week),lastActiveAt:stamp(-week+1)};
    });
    const start = await fetch(f.base + '/telegram/start',{method:'POST'});
    const browser = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const request = (await start.json()).data.id;
    await (await openInTelegram(f.auth,request,{id:1234,first_name:'Участник'}))(true);
    assert.ok(await f.repo.read(s => s.sessions.boundary), 'pending browser consumption has not issued a session');
    const result = await fetch(f.base + '/telegram/status/' + request,{headers:{cookie:browser}});
    assert.equal((await result.json()).data.status,'approved');
    const cookie = result.headers.getSetCookie().find(header => header.startsWith('klan_session='))!;
    const fresh = hashToken(cookie.split(';')[0]!.split('=')[1]!);
    assert.deepEqual(await f.repo.read(s => Object.keys(s.sessions).sort()),['legacyLive','recent',fresh].sort());
  } finally { await f.close(); }
});

test('personal session management enforces an exact 24-hour delay on the acting login', async () => {
  const day = 24 * 60 * 60_000;
  const start = Date.UTC(2026,10,25);
  let time = start;
  const f = await fixture({sessionTtlMs:7 * day}, {now:() => time});
  async function login(agent: string) {
    const res = await fetch(f.base + '/demo', {method:'POST',headers:{'user-agent':agent,'x-forwarded-for':'192.0.2.1'}});
    return res.headers.getSetCookie()[0]!.split(';')[0]!;
  }
  const get = async (cookie: string) => fetch(f.base + '/sessions', {headers:{cookie}});
  const remove = async (cookie: string, id: string) => fetch(f.base + '/sessions/' + id, {method:'DELETE',headers:{cookie}});
  try {
    const old = await login('Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36');
    time += day + 1000;
    const fresh = await login('Mozilla/5.0 (iPhone) Version/18.0 Mobile Safari/604.1');
    const freshList = (await (await get(fresh)).json()).data;
    const [self,other] = freshList.items;
    assert.equal(self.current,true);
    assert.equal(self.browser,'Safari'); assert.equal(self.os,'iOS'); assert.equal(self.ip,'127.0.0.1');
    assert.equal(self.createdAt,new Date(time).toISOString());
    assert.equal(other.current,false); assert.equal(other.browser,'Chrome'); assert.equal(other.os,'Windows');
    assert.equal(other.createdAt,new Date(start).toISOString());
    const key = hashToken(fresh.split('=')[1]!);
    assert.ok(!JSON.stringify(freshList).includes(key) && !JSON.stringify(freshList).includes(fresh.split('=')[1]!));
    assert.equal((await get('')).status,401);
    assert.equal((await remove(fresh,other.id)).status,403);
    time += day - 1;
    assert.equal((await remove(fresh,'others')).status,403);
    assert.equal(await f.auth.userFromCookie(old).then(Boolean),true);
    time++;
    assert.equal((await remove(fresh,other.id)).status,204);
    assert.equal((await get(old)).status,401);
    const second = await login('Firefox/130.0'); const third = await login('Chrome/130.0');
    assert.equal((await remove(fresh,'others')).status,204);
    for (const cookie of [second,third]) assert.equal((await get(cookie)).status,401);
    assert.equal((await (await get(fresh)).json()).data.items.length,1);
    const newCookie = await login('Chrome/130.0');
    const newId = (await (await get(newCookie)).json()).data.items[0].id;
    assert.equal((await remove(newCookie,newId)).status,204,'self logout remains available immediately');
    assert.equal((await get(newCookie)).status,401);
  } finally { await f.close(); }
});

test('old sessions keep unknown login details and start their management delay on first authenticated use', async () => {
  const day = 86_400_000;
  let time = Date.UTC(2026,10,25);
  const f = await fixture({sessionTtlMs:7 * day}, {now:() => time});
  const token = 'a'.repeat(64);
  const key = hashToken(token);
  const cookie = 'klan_session=' + token;
  const otherToken = 'b'.repeat(64);
  const otherKey = hashToken(otherToken);
  try {
    await f.repo.write(state => {
      state.sessions[key] = {userId:admin.id,source:'demo',expiresAt:new Date(time + 3 * day).toISOString()};
      state.sessions[otherKey] = {userId:'another-profile',expiresAt:new Date(time + 3 * day).toISOString()};
      state.sessions.expired = {userId:admin.id,expiresAt:new Date(time).toISOString()};
    });
    const list = () => fetch(f.base + '/sessions',{headers:{cookie}}).then(r => r.json()).then(r => r.data);
    const initial = await list();
    assert.equal(initial.items.length,1);
    assert.equal(initial.items[0].createdAt,null); assert.equal(initial.items[0].ip,null);
    assert.equal(initial.items[0].lastActiveAt,new Date(time).toISOString());
    assert.equal(initial.revokeOthersAfter,new Date(time + day).toISOString());
    time += 299999;
    assert.equal((await list()).items[0].lastActiveAt,initial.items[0].lastActiveAt);
    time++;
    assert.equal((await list()).items[0].lastActiveAt,new Date(time).toISOString());
    assert.equal((await list()).revokeOthersAfter,initial.revokeOthersAfter);
    time += day;
    const outsider = await f.repo.read(state => sessionList(state.sessions,otherKey,'another-profile',time).items[0]!);
    const remove = (id:string) => fetch(f.base + '/sessions/' + id,{method:'DELETE',headers:{cookie}});
    assert.equal((await remove(outsider.id)).status,404);
    assert.equal((await remove('others')).status,204);
    assert.ok(await f.repo.read(state => state.sessions[otherKey]));
  } finally { await f.close(); }
});
const memberTelegram: AuthDependencies = { telegramRequest: async <T>(method: string) =>
  (method === 'sendMessage' ? { message_id: telegramMessageId } : { status: 'member' }) as T };

async function openInTelegram(auth: ReturnType<typeof createAuth>, id: string, user: { id: number; first_name: string; username?: string }) {
  const chat = { id: user.id, type: 'private' };
  await auth.handleTelegramUpdate({ update_id: user.id, message: { from: user, chat, text: `/start ${id}` } });
  return (approve: boolean, messageId = telegramMessageId) => auth.handleTelegramUpdate({
    update_id: user.id + 1,
    callback_query: { id: 'synthetic-callback', from: user, data: `${approve ? 'ok' : 'no'}:${id}`, message: { message_id: messageId, chat } },
  });
}

test('Telegram membership excludes left, kicked and restricted non-members', () => {
  for (const status of ['creator', 'administrator', 'member']) assert.equal(isTelegramMember({ status }), true);
  assert.equal(isTelegramMember({ status: 'restricted', is_member: true }), true);
  for (const status of ['left', 'kicked', 'restricted', 'unknown']) assert.equal(isTelegramMember({ status }), false);
});

test('permanent access follows verified profile bindings and the latest saved communities throughout login', async () => {
  const checks: string[] = [];
  const f = await fixture({ demo:false, botInternalSecret:serviceSecret, telegramGroupMembershipRequired:false }, {
    telegramRequest:async <T>(method:string, payload:object) => {
      if (method === 'getChatMember') {
        const {chat_id,user_id} = payload as {chat_id:string;user_id:number};
        checks.push(chat_id);
        return { status: user_id === 222 && chat_id === '-202' ? 'member' : 'left' } as T;
      }
      return {message_id:telegramMessageId} as T;
    },
  });
  async function approve(id:number) {
    const start = await fetch(f.base + '/telegram/start', {method:'POST'});
    const browser = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const request = (await start.json()).data.id;
    await (await openInTelegram(f.auth, request, {id, first_name:admin.name, username:'member_' + id}))(true);
    return () => fetch(f.base + '/telegram/status/' + request, {headers:{cookie:browser}});
  }
  try {
    await f.repo.write(state => {
      state.telegramUsers['111'] = admin.id;
      state.accessSettings.site = {revision:'one', membersOnly:true, adminIds:[admin.id], groups:['-101','-202'].map(id => ({id,title:id}))};
    });
    const selected = await (await approve(111))();
    assert.equal((await selected.json()).data.user.role, 'admin');
    const cookie = selected.headers.getSetCookie().find(value => value.startsWith('klan_session='))!;
    assert.equal((await f.auth.userFromCookie(cookie))?.role, 'admin');
    assert.deepEqual(checks, []);
    assert.equal((await (await (await approve(333))()).json()).data.status,'denied');
    const member = await (await approve(222))();
    assert.equal((await member.json()).data.user.role, 'member');
    const memberCookie = member.headers.getSetCookie().find(value => value.startsWith('klan_session='))!;
    assert.equal((await f.auth.userFromCookie(memberCookie))?.role, 'member');
    const waiting = await approve(222);
    await f.repo.write(state => { state.accessSettings.site = {revision:'two',membersOnly:true,adminIds:[],groups:[{id:'-101',title:'Новая группа'}]}; });
    assert.equal((await (await waiting()).json()).data.status,'denied');
    assert.equal(await f.auth.userFromCookie(memberCookie),undefined);
    assert.equal(await f.auth.userFromCookie(cookie),undefined);
  } finally { await f.close(); }
});

test('Cookie parsing handles malformed escapes without crashing', () => {
  assert.equal(readCookie('foo=1; klan_session=abc%3D; bar=2', 'klan_session'), 'abc=');
  assert.equal(readCookie('klan_session=%ZZ', 'klan_session'), undefined);
  assert.equal(readCookie('other=abc', 'klan_session'), undefined);
});

test('Demo creates hashed session and logout revokes it', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/demo`, { method: 'POST' });
    assert.equal(response.status, 200);
    const header = response.headers.get('set-cookie')!;
    assert.match(header, /HttpOnly/i);
    assert.match(header, /SameSite=Lax/i);
    const cookie = header.split(';')[0]!;
    const token = cookie.split('=')[1]!;
    const state = await f.repo.read((value) => value);
    assert.ok(state.sessions[hashToken(token)]);
    assert.equal(state.activities.filter(a => a.actor.id === admin.id && a.action === 'зашел').length, 1);
    assert.equal(state.sessions[token], undefined);
    await f.repo.write((value) => {
      value.entities.push({ id: 'joined-event', type: 'events', title: 'Поход', description: '', status: 'active',
        category: 'offline', tags: [], createdAt: new Date().toISOString(), participants: [{ user: admin }] });
    });
    const me = await fetch(`${f.base}/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { data: User }).data.stats.events, 1, 'auth profile reflects current participation');
    assert.equal((await fetch(`${f.base}/logout`, { method: 'POST', headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${f.base}/me`, { headers: { cookie } })).status, 401);
  } finally { await f.close(); }
});

test('Demo entry remains disabled in production even if incorrectly configured', async () => {
  const f = await fixture({ production: true, demo: true });
  try { assert.equal((await fetch(`${f.base}/demo`, { method: 'POST' })).status, 404); }
  finally { await f.close(); }
});

test('Production account-only sign-in still needs bot approval and respects explicit admin IDs', async () => {
  const config = readConfig({
    NODE_ENV: 'production', APP_ORIGIN: 'https://192.0.2.33:8443', DATABASE_URL: 'postgresql://db/klan',
    BOT_INTERNAL_SECRET: serviceSecret,
    TELEGRAM_REQUIRE_GROUP_MEMBERSHIP: 'false', TELEGRAM_ADMIN_IDS: '12345',
  });
  const telegramCalls: string[] = [];
  const f = await fixture(config, { telegramRequest: async <T>(method: string) => {
    telegramCalls.push(method);
    return { message_id: telegramMessageId } as T;
  } });
  try {
    for (const [telegramId, role] of [[64321, 'member'], [12345, 'admin']] as const) {
      const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
      assert.equal(start.status, 200);
      const browserCookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
      const { data } = await start.json();
      const statusUrl = `${f.base}/telegram/status/${data.id}`;
      const pending = await fetch(statusUrl, { headers: { cookie: browserCookie } });
      assert.equal((await pending.json()).data.status, 'pending');
      assert.equal(pending.headers.get('set-cookie'), null);

      const respond = await openInTelegram(f.auth, data.id, { id: telegramId, first_name: 'Участник' });
      assert.equal((await (await fetch(statusUrl, { headers: { cookie: browserCookie } })).json()).data.status, 'pending');
      await respond(true);
      const approved = await fetch(statusUrl, { headers: { cookie: browserCookie, 'user-agent':'Mozilla/5.0 (Android) Chrome/130.0 Mobile Safari/537.36' } });
      const body = await approved.json();
      assert.equal(body.data.status, 'approved');
      assert.equal(body.data.user.access.level, role);
      const session = approved.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-klan_session='))!;
      assert.match(session, /; Secure/);
      const sessions = await fetch(f.base + '/sessions', {headers:{cookie:session.split(';')[0]!}});
      const [browser] = (await sessions.json()).data.items;
      assert.deepEqual([browser.current,browser.browser,browser.os,browser.ip],[true,'Chrome','Android','127.0.0.1']);
      assert.equal((await f.auth.userFromCookie(session.split(';')[0]))?.access?.level, role);
    }
    assert.deepEqual(telegramCalls, ['sendMessage', 'answerCallbackQuery', 'editMessageText', 'sendMessage', 'answerCallbackQuery', 'editMessageText']);
  } finally { await f.close(); }
});

test('Telegram shows the site as code and keeps the original request and decision times', async () => {
  for (const approve of [true, false]) {
    const origin = approve ? 'https://192.0.2.33:8443' : 'http://localhost:5173';
    let clock = Date.parse('2026-11-18T20:59:00Z');
    const messages: { text: string; entities?: unknown }[] = [];
    const f = await fixture({ origin, botInternalSecret: serviceSecret, telegramGroupMembershipRequired: false }, {
      now: () => clock,
      telegramRequest: async <T>(method: string, payload: object) => {
        if ('text' in payload) messages.push(payload as { text: string; entities?: unknown });
        return { message_id: telegramMessageId } as T;
      },
    });
    try {
      const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
      const { data } = await start.json();
      clock += 30_000;
      const respond = await openInTelegram(f.auth, data.id, { id: 12345, first_name: 'Участник' });
      const details = `Сайт: ${origin}\nВремя запроса: 18.11.2026, 23:59:00 МСК`;
      assert.ok(messages[0]?.text.includes(details));
      assert.ok(messages[0]?.text.includes(data.displayCode));
      clock += 75_000;
      await respond(approve);
      assert.ok(messages[1]?.text.includes(details));
      assert.equal(messages[1]?.text.includes('Код подтверждения'), false);
      assert.equal(messages[1]?.text.startsWith('✅ Вход подтверждён!\n\nВернитесь в браузер, в котором вы начали авторизацию. Вход завершится автоматически.'), approve);
      const label = approve ? 'Время подтверждения' : 'Время отказа';
      assert.ok(messages[1]?.text.includes(`${label}: 19.11.2026, 00:00:45 МСК`));
      clock += 5_000;
      await respond(!approve);
      assert.deepEqual(messages[2], messages[1]);
      for (const { text, entities } of messages) {
        assert.deepEqual(entities, [{ type: 'code', offset: text.indexOf(origin), length: origin.length }]);
        assert.equal(text.indexOf(origin), text.lastIndexOf(origin));
      }
    } finally { await f.close(); }
  }
});

test('a failed Telegram edit resends the same non-link site from the original login', async () => {
  const origin = 'https://dev.klan.example:9443';
  const messages: { method:string; text:string; entities:unknown }[] = [];
  const f = await fixture({ origin:'https://klan.example', botInternalSecret:serviceSecret, telegramGroupMembershipRequired:false }, {
    telegramRequest: async <T>(method: string, payload: object) => {
      if ('text' in payload && 'entities' in payload) messages.push({ method, text:String(payload.text), entities:payload.entities });
      if (method === 'editMessageText') throw new Error('edit failed');
      return { message_id:telegramMessageId } as T;
    },
  });
  try {
    const { data } = await (await fetch(f.base + '/telegram/start', { method:'POST' })).json();
    await f.repo.write(state => { state.authRequests[data.id]!.origin = origin; });
    const respond = await openInTelegram(f.auth, data.id, {id:12345,first_name:'Участник'});
    await respond(true);
    assert.deepEqual(messages.map(m => m.method), ['sendMessage','editMessageText','sendMessage']);
    assert.deepEqual(messages[2], { ...messages[1], method:'sendMessage' });
    for (const { text, entities } of messages) {
      assert.ok(text.includes(origin));
      assert.deepEqual(entities, [{ type:'code', offset:text.indexOf(origin), length:origin.length }]);
    }
  } finally { await f.close(); }
});

test('Demo selects only the configured profile and grants privileges only to its session', async () => {
  const romanId = 'pcm-2bd1e6d2-7b1f-447f-848b-f84cf302fa53';
  const f = await fixture({ demoUserId: romanId, demoAccessLevel: 'admin' });
  try {
    await f.repo.write(state => { state.users.push({ ...admin, id: romanId, publicId: 17, name: 'Роман Смирнов', role: 'member' }); });
    const response = await fetch(`${f.base}/demo?userId=admin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: admin.id, role: 'member' }) });
    assert.equal(response.status, 200);
    const user = (await response.json()).data;
    assert.equal(user.id, romanId);
    assert.equal(user.publicId, 17);
    assert.equal(user.role, 'admin');
    assert.equal(user.access.source, 'demo');
    assert.ok(user.access.capabilities.includes('members.manage'));
    const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
    assert.equal((await f.auth.userFromCookie(cookie))?.access?.level, 'admin');
    const state = await f.repo.read(value => value);
    assert.equal(state.users.find(value => value.id === romanId)?.role, 'member');
    assert.equal(state.users.find(value => value.id === romanId)?.access, undefined);
    assert.equal(Object.values(state.sessions)[0]?.source, 'demo');
    const token = cookie.split('=')[1]!;
    const production = createAuth(f.repo, { demo: true, production: true, origin: 'https://klan.example.org', port: 0, telegramGroups: [], adminTelegramIds: [], sessionTtlMs: 60000, demoUserId: romanId, demoAccessLevel: 'admin' });
    assert.equal(await production.userFromCookie(`__Host-klan_session=${token}`), undefined);
  } finally { await f.close(); }
});

test('Demo never falls back to the first admin when the configured profile is missing', async () => {
  for (const demoUserId of [undefined, 'missing-profile']) {
    const f = await fixture({ demoUserId });
    try {
      const response = await fetch(`${f.base}/demo`, { method: 'POST' });
      assert.equal(response.status, 503);
      assert.equal(await f.repo.read(state => Object.keys(state.sessions).length), 0);
    } finally { await f.close(); }
  }
});

test('Demo access defaults to member and cannot elevate a Telegram session', async () => {
  const f = await fixture({ demoAccessLevel: undefined, botInternalSecret: serviceSecret, telegramGroups: ['-100123'] }, memberTelegram);
  try {
    const response = await fetch(`${f.base}/demo`, { method: 'POST' });
    assert.equal((await response.json()).data.access.level, 'member', 'stored admin role does not elevate default demo');
    const token = 'e'.repeat(64);
    await f.repo.write(state => {
      state.telegramUsers['12345'] = admin.id;
      state.sessions[hashToken(token)] = { userId: admin.id, expiresAt: new Date(Date.now() + 60000).toISOString(), source: 'telegram' };
    });
    const elevatedDemo = createAuth(f.repo, { demo: true, production: false, port: 0, origin: 'http://localhost', telegramGroups: ['-100123'], botInternalSecret: serviceSecret, adminTelegramIds: [], sessionTtlMs: 60000, demoUserId: admin.id, demoAccessLevel: 'admin' }, undefined, memberTelegram);
    const principal = await elevatedDemo.userFromCookie(`klan_session=${token}`);
    assert.equal(principal?.access?.source, 'telegram');
    assert.equal(principal?.access?.level, 'member');
  } finally { await f.close(); }
});

test('equivalent access returned in JSONB key order does not write the profile during reads', async () => {
  const f = await fixture({ botInternalSecret: serviceSecret, telegramGroupMembershipRequired: false });
  try {
    const token = '9'.repeat(64);
    await f.repo.write(state => {
      const user = state.users[0]!;
      user.role = 'member';
      user.access = { source: 'telegram', level: 'member', capabilities: ['community.read'] };
      state.telegramUsers['43210'] = user.id;
      state.sessions[hashToken(token)] = { userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    });
    const revision = f.repo.revision;
    assert.equal((await f.auth.userFromCookie('klan_session=' + token))?.role, 'member');
    assert.equal(f.repo.revision, revision);
  } finally { await f.close(); }
});

test('Session expiry and fabricated cookies cannot authenticate', async () => {
  const f = await fixture();
  try {
    const expired = 'a'.repeat(64);
    await f.repo.write((state) => {
      state.sessions[hashToken(expired)] = { userId: admin.id, expiresAt: new Date(Date.now() - 1000).toISOString() };
    });
    assert.equal(await f.auth.userFromCookie(`klan_session=${expired}`), undefined);
    assert.equal(await f.auth.userFromCookie(`klan_session=${'b'.repeat(64)}`), undefined);
    assert.equal(await f.auth.userFromCookie('klan_session=__proto__'), undefined);
  } finally { await f.close(); }
});

test('poll and cancel only write when the requesting browser has a matching login to change', async t => {
  const f = await fixture({ botInternalSecret: serviceSecret });
  t.after(f.close);
  const start = await fetch(f.base + '/telegram/start', { method: 'POST' });
  const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
  const { id } = (await start.json()).data;
  const revision = f.repo.revision;
  const poll = () => fetch(f.base + '/telegram/status/' + id, {headers:{cookie}}).then(r => r.json());
  const cancel = (id: string, cookie: string) => fetch(f.base + '/telegram/cancel/' + id, {method:'POST',headers:{cookie}});
  assert.equal((await poll()).data.status, 'pending');
  assert.equal((await cancel(id, 'klan_auth=' + 'f'.repeat(64))).status, 204);
  assert.equal((await cancel('b'.repeat(48), cookie)).status, 204);
  assert.equal((await poll()).data.status, 'pending');
  assert.equal(f.repo.revision, revision);
  assert.equal((await cancel(id, cookie)).status, 204);
  assert.equal((await poll()).data.status, 'expired');
  assert.equal(f.repo.revision, revision + 1);
});

test('Telegram approval belongs to its initiating browser and can be consumed once', async () => {
  const f = await fixture({ botInternalSecret: serviceSecret, telegramGroups: ['-100123'] }, memberTelegram);
  try {
    const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
    assert.equal(start.status, 200);
    const browserCookie = start.headers.get('set-cookie')!.split(';')[0]!;
    const { data } = await start.json() as { data: { id: string; botUrl: string } };
    assert.match(data.botUrl, /https:\/\/t\.me\/test_bot\?start=[a-f0-9]{48}/);
    await f.repo.write((state) => {
      state.authRequests[data.id]!.status = 'approved';
      state.authRequests[data.id]!.userId = admin.id;
      state.authRequests[data.id]!.telegramId = '12345';
      state.telegramUsers['12345'] = admin.id;
    });
    const wrong = await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: `klan_auth=${'c'.repeat(64)}` } });
    assert.equal(wrong.status, 403);
    const approved = await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: browserCookie } });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json() as { data: { status: string } }).data.status, 'approved');
    assert.match(approved.headers.get('set-cookie')!, /klan_session=/);
    const replay = await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: browserCookie } });
    assert.equal((await replay.json() as { data: { status: string } }).data.status, 'expired');
  } finally { await f.close(); }
});

test('Session validation synchronizes configured Telegram admin role with stored profile', async () => {
  const f = await fixture({ demo: false, botInternalSecret: serviceSecret, telegramGroups: ['-100123'], adminTelegramIds: [] }, memberTelegram);
  try {
    const token = 'd'.repeat(64);
    await f.repo.write((state) => {
      state.telegramUsers['12345'] = admin.id;
      state.sessions[hashToken(token)] = { userId: admin.id, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    });
    assert.equal((await f.auth.userFromCookie(`klan_session=${token}`))?.role, 'member');
    assert.equal(await f.repo.read((state) => state.users.find((user) => user.id === admin.id)?.role), 'member');
  } finally {
    await f.close();
  }
});

test('Production bot approval uses secure cookies, exposes computed access, and cannot be replayed', async () => {
  const f = await fixture({ demo: false, production: true, origin: 'https://klan.example.org', botInternalSecret: serviceSecret, telegramGroups: ['-100123'], telegramGroupLevels: { '-100123': 'moderator' } }, memberTelegram);
  try {
    const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
    assert.equal(start.status, 200);
    const cookieHeader = start.headers.getSetCookie()[0]!;
    assert.match(cookieHeader, /^__Host-klan_auth=/);
    assert.match(cookieHeader, /; Secure/);
    assert.match(cookieHeader, /; HttpOnly/);
    const browserCookie = cookieHeader.split(';')[0]!;
    const { data } = await start.json();
    await (await openInTelegram(f.auth, data.id, { id: 12345, first_name: 'Новый участник' }))(true);
    const approved = await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: browserCookie } });
    const body = await approved.json();
    assert.equal(body.data.status, 'approved');
    assert.equal(body.data.user.role, 'member');
    assert.equal(body.data.user.publicId, 2);
    assert.equal(body.data.user.access.level, 'moderator');
    assert.ok(body.data.user.access.capabilities.includes('catalog.manage'));
    assert.ok(!body.data.user.access.capabilities.includes('analytics.read'));
    assert.ok(!JSON.stringify(body.data.user.access).includes('-100123'));
    assert.match(approved.headers.getSetCookie().join(';'), /__Host-klan_session=.*; Secure/);
    assert.equal((await (await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: browserCookie } })).json()).data.status, 'expired');
  } finally { await f.close(); }
});

test('Membership is rechecked between bot approval and session issuance', async () => {
  let member = true;
  const dependencies: AuthDependencies = { telegramRequest: async <T>(method: string) =>
    (method === 'sendMessage' ? { message_id: telegramMessageId } : { status: member ? 'member' : 'left' }) as T };
  const f = await fixture({ demo: false, botInternalSecret: serviceSecret, telegramGroups: ['-100123'] }, dependencies);
  try {
    const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
    const browserCookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const { data } = await start.json();
    await (await openInTelegram(f.auth, data.id, { id: 12345, first_name: 'Участник' }))(true);
    member = false;
    const denied = await fetch(`${f.base}/telegram/status/${data.id}`, { headers: { cookie: browserCookie } });
    assert.equal((await denied.json()).data.status, 'denied');
    assert.ok(!denied.headers.getSetCookie().some(value => value.startsWith('klan_session=')));
    assert.equal(await f.repo.read(state => Object.keys(state.sessions).length), 0);
  } finally { await f.close(); }
});

test('Telegram denial is final, forged button messages cannot approve, and the browser can cancel', async () => {
  const f = await fixture({ botInternalSecret: serviceSecret, telegramGroupMembershipRequired: false }, memberTelegram);
  try {
    const user = { id: 1234, first_name: 'Участник' };
    async function startRequest() {
      const start = await fetch(`${f.base}/telegram/start`, { method: 'POST' });
      const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
      const { data } = await start.json();
      assert.match(data.displayCode, /^\d{6}$/);
      return { id: data.id as string, headers: { cookie } };
    }
    const request = await startRequest();
    const respond = await openInTelegram(f.auth, request.id, user);
    const url = `${f.base}/telegram/status/${request.id}`;
    await respond(true, 999);
    assert.equal((await (await fetch(url, { headers: request.headers })).json()).data.status, 'pending');
    await respond(false);
    await respond(true);
    const rejected = await fetch(url, { headers: request.headers });
    assert.equal((await rejected.json()).data.status, 'rejected');
    assert.equal(rejected.headers.getSetCookie().length, 0);
    const cancelled = await startRequest();
    const approveCancelled = await openInTelegram(f.auth, cancelled.id, user);
    assert.equal((await fetch(`${f.base}/telegram/cancel/${cancelled.id}`, { method: 'POST', headers: cancelled.headers })).status, 204);
    await approveCancelled(true);
    assert.equal((await (await fetch(`${f.base}/telegram/status/${cancelled.id}`, { headers: cancelled.headers })).json()).data.status, 'expired');
    assert.equal(await f.repo.read(state => Object.keys(state.telegramUsers).length), 0);
    assert.equal(await f.repo.read(state => Object.keys(state.sessions).length), 0);
  } finally { await f.close(); }
});

test('Deployment administrators are pinned to verified Telegram accounts through approval and session refresh', async () => {
  const f = await fixture({demo:false,botInternalSecret:serviceSecret,telegramGroupMembershipRequired:false},memberTelegram);
  try {
    async function login(id:number, username:string, approve=true) {
      const response = await fetch(f.base+'/telegram/start',{method:'POST'});
      const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!;
      const request = (await response.json()).data;
      await (await openInTelegram(f.auth,request.id,{id,username,first_name:'Test'}))(approve);
      const status = await fetch(f.base+'/telegram/status/'+request.id,{headers:{cookie}});
      const data = (await status.json()).data;
      if (data.status === 'approved') {
        const session = status.headers.getSetCookie().find(value => value.startsWith('klan_session='))!.split(';')[0]!;
        assert.equal((await f.auth.userFromCookie(session))?.access?.level,data.user.access.level);
      }
      return data;
    }
    await f.repo.write(s => {s.users[0]!.username='Edhalilov';});
    assert.equal((await login(10011,'EDHALILOV',false)).status,'rejected');
    assert.deepEqual(await f.repo.read(s => s.managedAdmins),{});
    assert.equal((await login(10012,'eDhalilov')).status,'conflict');
    assert.deepEqual(await f.repo.read(s => s.managedAdmins),{});
    await f.repo.write(s => { delete s.users[0]!.username; });
    assert.equal((await login(10012,'eDhalilov')).user.access.level,'admin');
    assert.equal((await login(10012,'renamed')).user.role,'admin');
    assert.equal((await login(10013,'Edhalilov')).user.role,'member');
    assert.equal((await login(10014,'fedornabilkin')).user.role,'member');
    assert.equal((await login(364484915,'renamed_fedor')).user.role,'admin');
    assert.deepEqual(await f.repo.read(s => s.managedAdmins),{edhalilov:'10012'});
  } finally { await f.close(); }
});
