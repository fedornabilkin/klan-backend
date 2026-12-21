import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { MemoryRepository } from './repository.js';
import { createSeed } from './seed.js';
import { groupAddress } from './telegram-groups.js';
import { createBotChannel } from './bot-channel.js';

test('private message links identify the chat independently of message, topic and query', () => {
  for (const link of ['https://t.me/c/1234567890/42', 't.me/c/1234567890/299/411?single&comment=12',
    'https://T.ME/c/1234567890/42/?thread=12', '-1001234567890']) {
    assert.equal(groupAddress(link), '-1001234567890');
  }
  assert.equal(groupAddress('t.me/c/42/1'), '-1000000000042');
  assert.equal(groupAddress('t.me/c/997852516352/1'), '-1997852516352');
  assert.equal(groupAddress('t.me/test_chat/42?single'), '@test_chat');
  for (const invalid of ['1234567890', '-0', 't.me/c/1234', 't.me/c/0/1', 't.me/c/997852516353/1', 't.me/c/1/2/3/4',
    't.me/c/123/abc','t.me/+invite','t.me/joinchat/invite','https://t.me.evil.test/c/123/1','https://evil.test/t.me/c/123/1']) {
    assert.throws(() => groupAddress(invalid), { code:'INVALID_CHAT' });
  }
});

test('bot identity expires together with its command channel', async () => {
  let now = 0;
  const channel = createBotChannel(() => now);
  assert.equal(channel.botId(), undefined);
  await channel.next({ id:123, username:'test_bot' }, AbortSignal.abort());
  assert.equal(channel.botId(), 123);
  now += 60_001;
  assert.equal(channel.botId(), undefined);
});

test('admin checks the connected bot on resolve and again on save, with no writes on failure', async t => {
  const repo = new MemoryRepository(createSeed());
  const origin = 'http://localhost:5173';
  const chat = {id:'-1001234567890',title:'Закрытая группа'};
  const calls: object[] = [];
  let botId: number | undefined = 987654;
  let role = 'administrator';
  const { app } = createApp(repo, {port:0, demo:true, demoAccessLevel:'admin', demoUserId:'user-1', production:false, origin,
    telegramGroupMembershipRequired:false, telegramGroups:[], adminTelegramIds:[], sessionTtlMs:60000}, undefined, {
    botId: () => botId,
    async telegramRequest<T>(method: string, payload: object) {
      calls.push({method, payload});
      if (method === 'getChat') return {id:Number(chat.id), type:'supergroup', title:chat.title} as T;
      if (role === 'offline') throw new Error('test outage');
      return { status:role } as T;
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const headers = {origin,'content-type':'application/json'};
  const login = await fetch(base + '/auth/demo', {method:'POST', headers, body:'{}'});
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const request = async (method: 'PUT'|'POST', body: object) => {
    const response = await fetch(base + '/admin/access' + (method === 'POST' ? '/resolve' : ''),
      {method, headers:{...headers,cookie}, body:JSON.stringify(body)});
    return response.json();
  };
  const lookup = (address: string) => request('POST', {address, botId:1});
  assert.deepEqual((await lookup(' https://t.me/c/1234567890/299/411?single ')).data, chat);
  assert.deepEqual(calls, [
    {method:'getChat', payload:{chat_id:chat.id}},
    {method:'getChatMember', payload:{chat_id:chat.id,user_id:987654}},
  ]);
  assert.equal((await lookup('-1001111111111')).error.code,'CHAT_UNAVAILABLE');
  const save = {revision:null, membersOnly:true, adminIds:[], groups:[{...chat,title:'Подмена'}, chat]};
  for (role of ['member','left','kicked','restricted']) {
    assert.equal((await lookup(chat.id)).error.code, 'BOT_NOT_ADMIN');
  }
  assert.equal((await request('PUT',save)).error.code, 'BOT_NOT_ADMIN');
  role = 'offline';
  assert.equal((await lookup(chat.id)).error.code,'BOT_CHECK_FAILED');
  botId = undefined;
  assert.equal((await request('PUT',save)).error.code,'BOT_UNAVAILABLE');
  assert.equal(await repo.read(state => state.accessSettings.site),undefined);
  botId = 987654;
  role = 'administrator';
  calls.length = 0;
  const saved = (await request('PUT',save)).data;
  assert.deepEqual(saved.groups,[chat]);
  assert.equal(calls.length, 2);
  botId = undefined;
  const updated = (await request('PUT',{...save,revision:saved.revision,adminIds:['user-1']})).data;
  assert.deepEqual(updated.groups,[chat]);
  assert.deepEqual((await request('PUT',{...save,revision:updated.revision,membersOnly:false,groups:[]})).data.groups,[]);
});
