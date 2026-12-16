import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import pg from 'pg';
import { createApp } from './app.js';
import { createSeed } from './seed.js';
import { MemoryRepository, PostgresRepository } from './repository.js';
import { hashToken } from './auth.js';
import { usernameKey } from './shared/profile-identity.js';

function seed() {
  const state = createSeed();
  const [admin,one,two,other] = state.users;
  Object.assign(one,{name:'Семён Ветров',firstName:'Семён',lastName:'Ветров',username:'@Old_Handle',callsign:'Север',publicId:102});
  Object.assign(two,{name:'Ветров Семен',callsign:'Юг',username:undefined,publicId:103});
  Object.assign(other,{name:'Семён Ветров',username:'already_bound', publicId:104});
  state.telegramUsers['1234'] = other.id;
  state.telegramUsers['9876'] = admin.id;
  return state;
}
async function fixture(t: TestContext, state=seed()) {
  let now = Date.now();
  const token = 'a'.repeat(64);
  state.sessions[hashToken(token)] = { userId:state.users[0].id, expiresAt:new Date(now+48*3600000).toISOString() };
  const repo = new MemoryRepository(state);
  const origin = 'http://localhost:5173';
  const {app,auth} = createApp(repo, {port:0, demo:false, production:false, origin,
    botInternalSecret:'synthetic-secret-'.repeat(3),telegramGroupMembershipRequired:false,
    telegramGroups:[], adminTelegramIds:['9876'], sessionTtlMs:48*3600000}, undefined, {
    now:() => now, botUsername:()=>'example_login_bot',
    async telegramRequest<T>() { return {message_id:123} as T; },
  });
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(resolve => {server.close(() => resolve());server.closeAllConnections();}));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  const admin = 'klan_session=' + token;
  const post = (path:string, cookie:string, data:object={}) => fetch(base+path,{method:'POST',
    headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(data)});
  async function begin(id:number,username?:string,first_name='Семен',last_name='ВЕТРОВ') {
    const started = await post('/auth/telegram/start','');
    const cookie = started.headers.getSetCookie()[0].split(';')[0];
    const request = (await started.json()).data.id;
    const chat = {type:'private',id};
    const from = {id,username,first_name,last_name};
    await auth.handleTelegramUpdate({update_id:1,message:{text:'/start '+request,chat,from}});
    const confirm = () => auth.handleTelegramUpdate({update_id:2,callback_query:{id:'test',from,
      message:{message_id:123,chat},data:'ok:'+request}});
    const status = async (browser=cookie) => (await (await fetch(base+'/auth/telegram/status/'+request,{headers:{cookie:browser}})).json()).data;
    const choose = (publicId:number|null,browser=cookie) => post('/auth/telegram/profile/'+request,browser,{publicId});
    return {cookie,request,confirm,status,choose,cancel:()=>post('/auth/telegram/cancel/'+request,cookie)};
  }
  const claims = async () => (await (await fetch(base+'/admin/profile-claims',{headers:{cookie:admin}})).json()).data;
  const decide = (id:string,approve:boolean) => post('/admin/profile-claims/'+id,admin,{approve});
  async function remove(id:string) {
    const preview = await fetch(base+'/admin/users/'+id+'/deletion-preview',{headers:{cookie:admin}});
    assert.equal(preview.status,200);
    const { revision } = (await preview.json()).data;
    return fetch(base+'/users/'+id+'?revision='+revision,{method:'DELETE',headers:{cookie:admin,origin}});
  }
  return {repo,begin,claims,decide,remove,advance:(ms:number)=>{now+=ms;}};
}

test('retained binding wins after a duplicate is removed, even with a changed or colliding handle', async t => {
  const state=seed();
  const count=state.users.length;
  state.users.push({...state.users[3],id:'legacy-copy',publicId:105,username:' @ALREADY_BOUND '});
  state.telegramUsers['1235']='legacy-copy';
  const f=await fixture(t,state);
  assert.equal((await f.remove('legacy-copy')).status,200);
  assert.equal(await f.repo.read(s=>s.telegramUsers['1235']),undefined);
  for (const handle of ['ALREADY_BOUND','Old_Handle',undefined]) {
    const login=await f.begin(1234,handle);
    await login.confirm();
    const result=await login.status();
    assert.equal(result.status,'approved');
    assert.equal(result.user.id,'user-4');
    assert.equal(usernameKey(result.user.username),'already_bound');
    assert.equal((await login.status()).status,'expired');
  }
  const unbound=await f.begin(555,'ALREADY_BOUND');
  await unbound.confirm();
  assert.deepEqual(await unbound.status(),{status:'conflict'});
  assert.equal((await unbound.choose(null)).status,409);
  await f.repo.read(s=>{
    assert.equal(s.users.length,count);
    assert.equal(s.telegramUsers['555'],undefined);
    assert.equal(s.telegramUsers['1234'],'user-4');
  });
});

test('a contact handle reserves the profile, never grants access and cannot be bypassed with create',async t=>{
  const f=await fixture(t);
  const login=await f.begin(501,'old_HANDLE','Another','Name');
  assert.equal((await login.choose(102)).status,409);
  await login.confirm();
  const data=await login.status();
  assert.deepEqual(data,{status:'choose',choice:{allowNew:false,candidates:[{publicId:102,name:'Семён Ветров',callsign:'Север'}]}});
  assert.equal((await login.choose(null)).status,409);
  assert.equal((await login.choose(103)).status,409);
  assert.equal((await login.choose(102,'klan_auth='+'d'.repeat(64))).status,403);
  assert.equal((await login.choose(102)).status,204);
  const waiting=await login.status();
  assert.equal(waiting.status,'review');
  assert.equal((await login.choose(102)).status,409);
  assert.equal(await f.repo.read(s=>s.telegramUsers['501']),undefined);
  const [claim]=await f.claims();
  assert.equal(claim.reference,waiting.reference);
  assert.equal(claim.profile.publicId,102);
  assert.ok(!JSON.stringify(claim).includes(login.request));
  assert.equal((await f.decide(claim.id,true)).status,204);
  assert.equal((await f.decide(claim.id,true)).status,404);
  assert.equal((await login.status()).user.id,'user-2');
  const again=await f.begin(501,'Renamed_User');
  await again.confirm();
  assert.equal((await again.status()).user.id,'user-2');
  assert.deepEqual(await f.claims(),[]);
});

test('name matches require both names, handle reversed order, protect linked profiles and support a genuine namesake',async t=>{
  const f=await fixture(t);
  const login=await f.begin(502,'different_handle');
  await login.confirm();
  const {choice}=await login.status();
  assert.equal(choice.allowNew,true);
  assert.deepEqual(choice.candidates.map((c:{publicId:number})=>c.publicId),[102,103]);
  assert.equal((await login.choose(104)).status,409);
  assert.equal((await login.choose(103)).status,204);
  const [claim]=await f.claims();
  assert.equal((await f.decide(claim.id,false)).status,204);
  assert.equal((await login.status()).status,'declined');
  assert.equal(await f.repo.read(s=>s.telegramUsers['502']),undefined);
  const namesake=await f.begin(502,'different_handle','Семён Ветров','');
  await namesake.confirm();
  assert.equal((await namesake.choose(null)).status,204);
  const created=await namesake.status();
  assert.equal(created.status,'approved');
  assert.ok(created.user.publicId>104);
  const partial=await f.begin(503,undefined,'Семён','');
  await partial.confirm();
  assert.equal((await partial.status()).status,'approved');
});

test('review can outlive a closed browser but cannot revive its login or change an existing link',async t=>{
  const f=await fixture(t);
  const login=await f.begin(504,'new_contact');
  await login.confirm();
  await login.choose(103);
  await login.cancel();
  f.advance(6*60_000);
  const fresh=await f.begin(504,'new_contact');
  await fresh.confirm();
  assert.equal((await fresh.status()).status,'review');
  const [claim]=await f.claims();
  assert.equal((await f.decide(claim.id,true)).status,204);
  assert.equal((await login.status()).status,'expired');
  const {user}=await fresh.status();
  assert.equal(user.id,'user-3');
  assert.equal(user.username,'new_contact');
  const changed=await f.begin(505,'old_handle');
  await changed.confirm();
  await changed.choose(102);
  const [stale]=await f.claims();
  await f.repo.write(s=>{s.telegramUsers['9000']='user-2';});
  assert.equal((await f.decide(stale.id,true)).status,409);
  assert.equal(await f.repo.read(s=>s.telegramUsers['505']),undefined);
  f.advance(25*3600000);
  assert.equal((await f.decide(stale.id,true)).status,404);
});

test('simultaneous logins and profile edits cannot create duplicate normalized usernames',async t=>{
  const f=await fixture(t);
  const first=await f.begin(601,'Fresh_Name','One','');
  const second=await f.begin(602,'fresh_name','Two','');
  await Promise.all([first.confirm(),second.confirm()]);
  assert.deepEqual([(await first.status()).status,(await second.status()).status].sort(),['approved','conflict']);
  await assert.rejects(f.repo.write(s=>{s.users[2].username=' @FRESH_NAME ';}),{code:'USERNAME_TAKEN'});
  const delayed=await f.begin(603,'unused_handle');
  await delayed.confirm();
  await f.repo.write(s=>{s.users[4].username='unused_handle';});
  assert.equal((await delayed.choose(null)).status,409);
  assert.equal(await f.repo.read(s=>s.users.filter(u=>usernameKey(u.username)==='fresh_name').length),1);
});

test('PostgreSQL index enforces uniqueness without deleting pre-existing duplicates', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const schema = 'telegram_test_' + randomUUID().replaceAll('-','');
  const db=new pg.Client({connectionString:url.href});
  await db.connect();
  await db.query('CREATE SCHEMA '+schema);
  url.searchParams.set('options','-c search_path='+schema);
  const repo=new PostgresRepository(url.href);
  try {
    await db.query('SET search_path TO '+schema);
    await repo.migrate();
    await repo.write(s=>{s.users=seed().users;});
    const assign=(name:string)=>db.query("UPDATE klan_users SET data=jsonb_set(data,'{username}',to_jsonb($1::text)) WHERE id='user-3'",[name]);
    await assert.rejects(assign('  old_handle '),{code:'23505'});
    await db.query('DROP INDEX klan_users_username_unique; DELETE FROM klan_migrations WHERE version=14');
    await assign('OLD_HANDLE');
    await repo.migrate();
    assert.equal(await repo.read(s=>s.users.filter(u=>usernameKey(u.username)==='old_handle').length),2);
    await assert.rejects(repo.write(s=>{s.users[3].username='old_handle';}),{code:'USERNAME_TAKEN'});
    await repo.write(s=>{delete s.users.find(u=>u.id==='user-3')!.username;});
    await repo.migrate();
    await assert.rejects(assign('Old_Handle'),{code:'23505'});
  } finally {await repo.close();await db.query('DROP SCHEMA '+schema+' CASCADE');await db.end();}
});
