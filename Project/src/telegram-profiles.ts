import { randomUUID } from 'node:crypto';
import type { DatabaseState } from './repository.js';
import type { User } from './shared/contracts.js';
import type { AccessSummary } from './shared/access.js';
import { normalizeTelegramUsername, usernameKey } from './shared/profile-identity.js';
import { allocateUserPublicId } from './user-ids.js';
import { bindDeploymentAdmin } from './deployment-admins.js';
import { accessForLevel } from './access.js';
import { HttpError, notFound } from './errors.js';

type Login = DatabaseState['authRequests'][string];
export interface TelegramProfile { firstName: string; lastName?: string; username?: string }
export interface ProfileOption { publicId: number; name: string; callsign?: string }
export interface ProfileChoice { candidates: ProfileOption[]; allowNew: boolean }
export interface ProfileClaim { id: string; until: string; target: string }

function fullName(identity: TelegramProfile) {
  return [identity.firstName, identity.lastName].filter(Boolean).join(' ').trim().slice(0,120);
}

function words(value: string) {
  return value.normalize('NFKC').toLowerCase().replaceAll('ё','е')
    .replace(/\[[^\]]*\]/gu,' ').replace(/[^\p{L}’'-]+/gu,' ').trim().split(/\s+/u);
}

// Telegram sometimes supplies both names in first_name. Legacy profiles may put the surname first.
function sameName(identity: TelegramProfile, user: User) {
  const given = words(fullName(identity));
  const saved = words(user.firstName && user.lastName ? user.firstName + ' ' + user.lastName : user.name);
  if ([given,saved].some(parts => parts.length < 2 || parts.length > 3 || parts.some(p => !/^\p{L}{2,}(?:[-’']\p{L}{2,})*$/u.test(p)))) return false;
  const shorter = given.length <= saved.length ? given : saved;
  const remaining = [...(shorter === given ? saved : given)];
  return shorter.every(part => {
    const index = remaining.indexOf(part);
    if (index < 0) return false;
    remaining.splice(index,1);
    return true;
  });
}

function eligible(state: DatabaseState, user: User) {
  return user.role === 'member' && (!user.access || user.access.level === 'member')
    && !state.accessSettings.site?.adminIds.includes(user.id)
    && !Object.values(state.telegramUsers).includes(user.id);
}

function candidates(state: DatabaseState, identity: TelegramProfile) {
  const key = usernameKey(identity.username);
  const exact = key ? state.users.filter(user => usernameKey(user.username) === key) : [];
  if (exact.length) {
    // A recycled handle cannot replace a binding or be used to register a duplicate.
    return { users: exact.length === 1 && eligible(state,exact[0]) ? exact : [], allowNew:false };
  }
  return { users:state.users.filter(user => sameName(identity,user) && eligible(state,user)), allowNew:true };
}

function option(user: User): ProfileOption {
  return { publicId:user.publicId!, name:user.name, callsign:user.callsign };
}

function approve(state: DatabaseState, request: Login, identity: TelegramProfile, access: AccessSummary, now: number, existing?: User) {
  const telegramId = request.telegramId!;
  const username = normalizeTelegramUsername(identity.username ?? '');
  if (bindDeploymentAdmin(state.managedAdmins, telegramId, username)) access = accessForLevel('admin','telegram');
  const role = access.level === 'admin' ? 'admin' : 'member';
  let user = existing;
  if (!user) {
    const name = fullName(identity);
    user = {
      id: randomUUID(), publicId: allocateUserPublicId(state), name, role, access, bio:'',
      location:{ city:'', country:'', lat:null, lng:null }, tags:[],
      initials:name.split(/\s+/).map(part => part[0]).slice(0,2).join('').toUpperCase(),
      color:'#f97316', facts:[], interests:[], achievements:[],
      stats:{ events:0, challenges:0, books:0 }, joinedAt:new Date(now).toISOString(),
    };
    state.users.push(user);
    state.telegramUsers[telegramId] = user.id;
  }
  user.role = role;
  user.access = access;
  if (username && !state.users.some(other => other.id !== user.id && usernameKey(other.username) === usernameKey(username))) {
    user.username = username;
  }
  request.status = 'approved';
  request.userId = user.id;
  delete request.choice;
  delete request.identity;
}

function pendingClaim(state: DatabaseState, id: string, now: number) {
  return Object.values(state.authRequests).find(r => r.telegramId === id && r.status === 'review' && r.claim && Date.parse(r.claim.until) > now);
}

/** Called only after approval in the bound Telegram chat and a successful access check. */
export function resolveTelegramProfile(state: DatabaseState, request: Login, identity: TelegramProfile, access: AccessSummary, now: number) {
  const id = request.telegramId!;
  const bound = state.telegramUsers[id];
  if (bound) {
    const user = state.users.find(user => user.id === bound);
    if (!user) request.status = 'conflict';
    else approve(state,request,identity,access,now,user);
    return;
  }
  const pending = pendingClaim(state,id,now);
  if (pending) {
    request.status = 'review';
    request.userId = pending.userId;
    request.reference = pending.reference;
    return;
  }
  const { users,allowNew } = candidates(state,identity);
  if (!users.length) {
    if (allowNew) approve(state,request,identity,access,now);
    else request.status = 'conflict';
    return;
  }
  request.status = 'choose';
  request.identity = identity;
  request.choice = { candidates:users.map(option).sort((a,b) => a.publicId - b.publicId), allowNew };
}

function fingerprint(user: User) {
  return JSON.stringify([user.id,user.publicId,user.name,user.callsign,usernameKey(user.username)]);
}

export function selectTelegramProfile(state: DatabaseState, request: Login, publicId: number | null, access: AccessSummary, now: number) {
  const { identity, choice, telegramId } = request;
  const stale = () => new HttpError(409,'LOGIN_CHANGED','Данные изменились. Начните вход заново.');
  if (request.status !== 'choose' || !identity || !choice || !telegramId
    || state.telegramUsers[telegramId] || pendingClaim(state,telegramId,now)) throw stale();
  const { users, allowNew } = candidates(state,identity);
  if (publicId === null) {
    if (!choice.allowNew || !allowNew) throw stale();
    approve(state,request,identity,access,now);
    return;
  }
  const selected = users.find(user => user.publicId === publicId);
  if (!selected || !choice.candidates.some(item => item.publicId === publicId && item.name === selected.name && item.callsign === selected.callsign)) throw stale();
  // Names and contact handles are editable. A selection alone never grants access.
  request.status = 'review';
  request.userId = selected.id;
  request.claim = { id:randomUUID(), until:new Date(now + 24*60*60_000).toISOString(), target:fingerprint(selected) };
  request.reference = request.claim.id.slice(0,8).toUpperCase();
  delete request.choice;
}

export function profileClaims(state: DatabaseState, now: number) {
  return Object.values(state.authRequests).flatMap(request => {
    const { claim,identity,userId } = request;
    if (request.status !== 'review' || !claim || !identity || Date.parse(claim.until) <= now) return [];
    const user = state.users.find(u => u.id === userId);
    if (!user) return [];
    return [{ id:claim.id, reference:request.reference, name:fullName(identity), username:identity.username,
      profile:{ ...option(user), username:user.username }, until:claim.until }];
  });
}

export function decideProfileClaim(state: DatabaseState, id: string, accepted: boolean, now: number) {
  const request = Object.values(state.authRequests).find(r => r.status === 'review' && r.claim?.id === id);
  if (!request?.claim || !request.identity || !request.telegramId || Date.parse(request.claim.until) <= now) throw notFound();
  if (accepted) {
    const target = candidates(state,request.identity).users.find(user => user.id === request.userId);
    if (!target || fingerprint(target) !== request.claim.target || state.telegramUsers[request.telegramId]) {
      throw new HttpError(409,'PROFILE_CHANGED','Профиль или привязка изменились. Отклоните заявку и попросите участника повторить вход.');
    }
    const handle = normalizeTelegramUsername(request.identity.username ?? '');
    if (handle && !usernameKey(target.username)) target.username = handle;
    state.telegramUsers[request.telegramId] = target.id;
  }
  for (const login of Object.values(state.authRequests)) {
    if (login.status !== 'review' || login.telegramId !== request.telegramId || login.userId !== request.userId || login.reference !== request.reference) continue;
    login.status = accepted ? 'approved' : 'declined';
    delete login.claim;
    delete login.identity;
  }
}
