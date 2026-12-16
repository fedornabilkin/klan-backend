import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { createSeed } from './seed.js';
import { MemoryRepository, PostgresRepository } from './repository.js';
import { createEntity, editEntity, hydrateUser, leaveEntity, querySchema } from './domain.js';
import { setTeamRole } from './team-members.js';
import { teamTags } from './team-tags.js';

function fixture() {
  const state = createSeed();
  const [a,b,c] = state.users;
  const team = state.entities.find(e => e.id === 'team-1')!;
  const old = { id:'legacy', name:'Прежний' };
  const shared = { id:'tag-x', name:'Волонтёрство' };
  const rare = { id:'tag-y', name:'Альпинизм' };
  a!.tags = [rare,rare,shared];
  b!.tags = [{id:'alias', name:'  ВОЛОНТЕРСТВО '}];
  c!.tags = [{id:'swim', name:'Плавание'}];
  team.category = 'Любительская';
  team.tags = [old];
  team.participants = [{user:{...a!,tags:[old]}}, {user:b!}, {user:c!}];
  return {state, team, admin:a!, member:b!, rare, shared, old};
}

test('team interests rank by distinct live members, ignore snapshots, and update after a profile edit and departure', async () => {
  const {state,team,admin,member,rare,shared,old} = fixture();
  const profiles = new Map(state.users.map(u => [u.id,u]));
  const repeated = [team.participants[0]!, ...team.participants, {user:{id:'gone'}}];
  assert.deepEqual(teamTags({participants:repeated},profiles).map(t => t.name),[shared.name,rare.name,'Плавание']);
  const repo = new MemoryRepository(state);
  const read = () => repo.read(s => s.entities.find(e => e.id === team.id)!);
  assert.equal((await read()).category,'');
  assert.equal((await read()).tags.length,3);
  const input = {title:'Команда', description:'', category:'Старая категория', tags:Array(35).fill(old)};
  const created = await repo.write(s => createEntity(s,'teams',input,admin));
  assert.deepEqual([created.category,created.tags],['',[]]);
  const edited = await repo.write(s => editEntity(s,'teams',team.id,input,admin));
  assert.deepEqual([edited.category,edited.tags[0]],['',shared]);
  await repo.write(s => { s.users.find(u => u.id === admin.id)!.tags = [rare]; });
  assert.equal((await read()).tags[0]!.id,rare.id);
  const left = await repo.write(s => leaveEntity(s,'teams',team.id,member));
  assert.deepEqual(left.tags.map(t => t.name),[rare.name,'Плавание']);
  assert.deepEqual((await read()).tags,left.tags);
});

test('only active captains and deputies receive the leadership marker', () => {
  const {state,team,admin,member} = fixture();
  const leader = () => hydrateUser(state,member).isTeamLeader;
  for (const role of ['captain','deputy','member','captain']) {
    setTeamRole(state,team.id,member.id,{role},admin);
    assert.equal(leader(),role !== 'member');
  }
  team.status = 'archived';
  assert.equal(leader(),false);
});

test('PostgreSQL migrates legacy teams once and refreshes searchable cards and leadership', {skip:!process.env.TEST_DATABASE_URL}, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const schema = 'team_test_' + randomUUID().replaceAll('-','');
  const db = new pg.Client({connectionString:url.href});
  await db.connect();
  await db.query('CREATE SCHEMA '+schema);
  url.searchParams.set('options','-c search_path='+schema);
  const repo = new PostgresRepository(url.href);
  try {
    await db.query('SET search_path TO '+schema);
    await repo.migrate();
    const {state,team,member,admin,shared,rare} = fixture();
    await repo.write(s => { s.users=state.users; s.entities=[team]; });
    await db.query("UPDATE klan_entities SET data=data || jsonb_build_object('category','Old','tags','[]'::jsonb) WHERE kind='teams'");
    await db.query('DELETE FROM klan_migrations WHERE version=15');
    await repo.migrate();
    await repo.migrate();
    const cards = (tag:string) => repo.list('teams',querySchema.parse({tag}),true,true);
    const page = await cards(shared.name);
    assert.equal(page.meta.total,1);
    assert.equal(page.data[0]?.category,'');
    assert.equal(page.data[0]?.tags[0].name,shared.name);
    const first = team.participants[2]!.user;
    await repo.write(s => {
      setTeamRole(s,team.id,admin.id,{role:'captain'},admin);
      setTeamRole(s,team.id,first.id,{role:'deputy'},admin);
      setTeamRole(s,team.id,member.id,{role:'deputy'},admin);
    });
    const leaders = () => repo.presenceProfiles([admin.id, member.id, first.id]);
    assert.deepEqual((await leaders()).map(p => p.teamPosition), ['captain','secondDeputy','firstDeputy']);
    const profile = await repo.detail('users',member.id,true,false);
    assert.ok('teamPosition' in profile && profile.teamPosition === 'secondDeputy');
    const detail = await repo.detail('teams',team.id,true,true);
    assert.ok('people' in detail && detail.people.some(u => u.id === member.id && u.isTeamLeader && u.teamPosition === 'secondDeputy'));
    await repo.write(s => setTeamRole(s,team.id,first.id,{role:'member'},admin));
    assert.deepEqual((await leaders()).map(p => p.teamPosition), ['captain','firstDeputy',null]);
    await repo.write(s => { s.users.find(u => u.id === admin.id)!.tags=[]; });
    assert.equal((await cards(rare.name)).meta.total,0);
    await repo.write(s => leaveEntity(s,'teams',team.id,member));
    assert.equal((await repo.presenceProfiles([member.id]))[0]?.isTeamLeader,false);
    assert.equal((await cards(shared.name)).meta.total,0);
  } finally { await repo.close(); await db.query('DROP SCHEMA '+schema+' CASCADE'); await db.end(); }
});
