import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from './app.js';
import { hashToken } from './auth.js';
import { MemoryRepository } from './repository.js';
import { createSeed } from './seed.js';
import type { MemberDeletionPreview } from './shared/member-deletion.js';

test('admin session list and confirmed removal affect only the selected member', async t => {
  const state = createSeed();
  const [admin, member, other] = state.users;
  const owner = member.id;
  const now = Date.now();
  const iso = (delta: number) => new Date(now + delta).toISOString();
  const token = 'a'.repeat(64);
  const targetKey = hashToken('b'.repeat(64));
  state.sessions = {
    [hashToken(token)]: { userId:admin.id, source:'demo', expiresAt:iso(60000), createdAt:iso(-2 * 86400000) },
    [targetKey]: { userId:owner, expiresAt:iso(60000), lastActiveAt:iso(-100), ip:'192.0.2.1', os:'Linux', browser:'Chrome' },
    previous: { userId:owner, expiresAt:iso(60000), lastActiveAt:iso(-200), browser:'Firefox' },
    expired: { userId:owner, expiresAt:iso(0) },
    idle: { userId:owner, expiresAt:iso(60000), lastActiveAt:iso(-8 * 86400000) },
    unrelated: { userId:other.id, expiresAt:iso(60000) },
  };
  state.telegramUsers = { '123': owner, '456': other.id };
  state.authRequests = { login: { userId:owner, browserHash:'private-hash', status:'approved', expiresAt:iso(30000) } };
  state.accessSettings.site = { adminIds:[owner, admin.id], revision:'before', groups:[], membersOnly:true };
  state.notes.push({ id:'n', text:'Private text', owner, createdAt:iso(0), status:'archive' });
  state.dayItems.push({ id:'a', name:'Private task', owner, killer:false });
  state.dayLogs.push({ id:'d', owner, date:'2026-01-01', slots:{0:'a',1:'a'} });
  const item = { owner, name:'Test item', unit:'count' as const, members:[owner] };
  state.checklistItems = [
    { ...item, id:'personal' },
    { ...item, id:'shared', members:[owner,other.id], priorities:[{user:owner, month:'2026-01'}] },
    { ...item, id:'history' },
    { ...item, id:'prior', members:[], priorities:[{user:other.id, month:'2025-12'}] },
    { ...item, id:'other', owner:other.id },
  ];
  state.checklistMarks = [
    { id:'one', item:'personal', user:owner, date:'2026-01-01', value:1 },
    { id:'two', item:'shared', user:owner, date:'2026-01-01', value:0 },
    { id:'three', item:'history', user:other.id, date:'2026-01-01', value:4 },
  ];
  const challenge = state.entities.find(entity => entity.id === 'challenge-1')!;
  challenge.pendingResults = [member,other].map(user => ({ user, sourceCell:'A1', value:10, reason:'unknown date' }));
  const event = state.entities.find(entity => entity.id === 'event-1')!;
  event.organizer = { userId:owner };
  event.participants[1].comment = 'Private comment';
  state.entities.find(entity => entity.id === 'feedback-1')!.author = member;
  const repo = new MemoryRepository(state);
  for (const userId of [owner,other.id]) await repo.write({resource:'feedback', id:'feedback-1', userId, liked:true, drafts:false});
  const revoked: string[][] = [];
  const origin = 'http://localhost:5173';
  const { app } = createApp(repo, {
    demo:true, demoUserId:admin.id, demoAccessLevel:'admin', origin, production:false, port:0,
    sessionTtlMs:86400000, telegramGroups:[], adminTelegramIds:[],
  }, undefined, { now:() => now }, undefined, keys => revoked.push(keys));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const request = (path: string, method='GET') => fetch(base + path, { method, headers:{ origin, cookie:'klan_session=' + token } });
  const id = await repo.read(s => s.users.find(u => u.id === owner)!.publicId);
  const sessions = await request('/admin/users/' + id + '/sessions');
  assert.match(sessions.headers.get('cache-control')!, /no-store/);
  const { items } = (await sessions.json()).data;
  assert.deepEqual(items.map((item:{browser:string}) => item.browser), ['Chrome','Firefox']);
  assert.ok(items.every((item:{current:boolean}) => !item.current));
  assert.equal(items[0].ip,'192.0.2.1');
  assert.ok(!JSON.stringify(items).includes(targetKey));
  assert.equal((await request('/auth/sessions/' + items[0].id, 'DELETE')).status,404);
  const readPreview = async (): Promise<MemberDeletionPreview> => {
    const response = await request('/admin/users/' + id + '/deletion-preview');
    assert.equal(response.status,200);
    const text = await response.text();
    assert.doesNotMatch(text,/Private|private-hash|192\.0\.2/);
    return JSON.parse(text).data;
  };
  const { removed, retained, revision } = await readPreview();
  assert.equal(removed.sessions,4);
  assert.equal(removed.checklistMarks,2);
  assert.equal(removed.checklistMemberships,4);
  assert.equal(removed.checklistPriorities,1);
  assert.equal(removed.personalChecklistItems,1);
  assert.equal(removed.pendingResults,1);
  assert.ok(removed.challengeResults > 0 && removed.challengeEntries > 0 && removed.teamMemberships > 0);
  assert.equal(removed.eventComments,1);
  assert.equal(removed.likes,1);
  assert.equal(removed.daySlots,2);
  assert.equal(removed.notes,1);
  assert.equal(removed.permanentAccess,1);
  assert.equal(retained.sharedChecklistItems,3);
  assert.ok(retained.authoredEntries >= 1);
  assert.ok(retained.organizedEvents >= 1);
  const remove = (value:string) => request('/users/' + owner + '?revision=' + value,'DELETE');
  await repo.write(s => { s.notes.push({...s.notes[0], id:'new'}); });
  assert.equal((await remove(revision)).status,409);
  assert.equal(revoked.length,0);
  const updated = await readPreview();
  assert.equal(updated.removed.notes,2);
  assert.equal((await remove(updated.revision)).status,200);
  assert.equal(revoked.length,1);
  assert.deepEqual(revoked[0].sort(), [targetKey,'previous','expired','idle'].sort());
  assert.equal((await request('/admin/users/' + id + '/sessions')).status,404);
  assert.deepEqual((await repo.likeSummaries(['feedback-1'], other.id)).get('feedback-1'), { count:1, liked:true });
  await repo.read(s => {
    assert.deepEqual(s.accessSettings.site?.adminIds,[admin.id]);
    assert.notEqual(s.accessSettings.site?.revision,'before');
    assert.deepEqual(s.telegramUsers, { '456': other.id });
    assert.deepEqual(s.authRequests, {});
    assert.deepEqual(Object.keys(s.sessions).sort(),[hashToken(token),'unrelated'].sort());
    assert.equal(s.notes.length + s.dayItems.length + s.dayLogs.length,0);
    assert.deepEqual(s.checklistMarks.map(row => row.id),['three']);
    assert.deepEqual(s.checklistItems.map(row => row.owner),[null,null,null,other.id]);
    assert.deepEqual(s.checklistItems.map(row => row.members),[[other.id],[],[],[]]);
    assert.deepEqual(s.checklistItems.flatMap(row => row.priorities ?? []),[{user:other.id,month:'2025-12'}]);
    assert.equal(s.entities.length,state.entities.length);
    for (const entity of s.entities) {
      assert.notEqual(entity.author?.id,owner);
      assert.ok(!entity.participants.some(p => p.user.id === owner));
      assert.ok(!entity.readers?.some(reader => reader.id === owner));
      assert.ok(!entity.results?.some(result => result.user.id === owner));
    }
    assert.equal(s.entities.find(e => e.id === event.id)!.organizer,undefined);
    assert.deepEqual(s.entities.find(e => e.id === challenge.id)!.pendingResults?.map(r => r.user.id),[other.id]);
    assert.ok(s.activities.some(activity => activity.actor.id === owner));
  });
});
