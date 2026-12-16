import { createHash, randomUUID } from 'node:crypto';
import { getUser } from './domain.js';
import { HttpError } from './errors.js';
import type { DatabaseState } from './repository.js';
import type { MemberDeletionPreview } from './shared/member-deletion.js';

// Plan against a single repository snapshot. Only the DELETE transaction calls apply().
export async function planMemberDeletion(state: DatabaseState, target: string, actor: string, countLikes: (id: string) => Promise<number>) {
  const user = getUser(state, target);
  const id = user.id;
  if (id === actor) throw new HttpError(409, 'SELF_DELETE', 'Нельзя удалить собственную административную учётную запись');

  const sessions = Object.keys(state.sessions).filter(key => state.sessions[key]!.userId === id);
  const links = Object.keys(state.telegramUsers).filter(key => state.telegramUsers[key] === id);
  const requests = Object.keys(state.authRequests).filter(key => state.authRequests[key]!.userId === id);
  const policy = state.accessSettings.site;
  const logs = state.dayLogs.filter(log => log.owner === id);
  const marks = state.checklistMarks.filter(mark => mark.user !== id);
  const usedByOthers = new Set(marks.map(mark => mark.item));
  const removed: MemberDeletionPreview['removed'] = {
    sessions: sessions.length, telegramLinks: links.length, authRequests: requests.length,
    permanentAccess: Number(policy?.adminIds.includes(id) ?? false),
    facts: user.facts?.length ?? 0, achievements: user.achievements?.length ?? 0,
    interests: user.interests?.length ?? 0, profileTags: user.tags?.length ?? 0,
    notes: state.notes.filter(note => note.owner === id).length,
    dayLogs: logs.length, daySlots: logs.reduce((sum, log) => sum + Object.keys(log.slots).length, 0),
    dayItems: state.dayItems.filter(item => item.owner === id).length,
    checklistMarks: state.checklistMarks.length - marks.length, checklistMemberships: 0, checklistPriorities: 0, personalChecklistItems: 0,
    challengeEntries: 0, challengeResults: 0, pendingResults: 0, teamMemberships: 0,
    eventEntries: 0, eventItems: 0, eventComments: 0, booksRead: 0, likes: await countLikes(id),
  };
  const retained = { sharedChecklistItems: 0, authoredEntries: 0, organizedEvents: 0 };
  const checklistItems: DatabaseState['checklistItems'] = [];
  for (const item of state.checklistItems) {
    const members = item.members.filter(member => member !== id);
    const priorities = item.priorities?.filter(priority => priority.user !== id);
    removed.checklistMemberships += item.members.length - members.length;
    removed.checklistPriorities += (item.priorities?.length ?? 0) - (priorities?.length ?? 0);
    if (item.owner === id) {
      // Unsubscribing preserves past marks and priorities, even when nobody is currently subscribed.
      if (!members.length && !priorities?.length && !usedByOthers.has(item.id)) {
        removed.personalChecklistItems++;
        continue;
      }
      retained.sharedChecklistItems++;
    }
    checklistItems.push({ ...item, members, priorities, owner: item.owner === id ? null : item.owner });
  }

  const entities = state.entities.map(entity => {
    const next = { ...entity };
    next.participants = entity.participants.filter(entry => {
      if (entry.user.id !== id) return true;
      if (entity.type === 'challenges') removed.challengeEntries++;
      if (entity.type === 'teams') removed.teamMemberships++;
      if (entity.type === 'events') {
        removed.eventEntries++;
        removed.eventItems += entry.items?.length ?? 0;
        if (entry.comment) removed.eventComments++;
      }
      return false;
    });
    if (entity.results) {
      next.results = entity.results.filter(result => result.user.id !== id);
      removed.challengeResults += entity.results.length - next.results.length;
    }
    if (entity.pendingResults) {
      next.pendingResults = entity.pendingResults.filter(result => result.user.id !== id);
      removed.pendingResults += entity.pendingResults.length - next.pendingResults.length;
    }
    if (entity.readers) {
      next.readers = entity.readers.filter(reader => reader.id !== id);
      removed.booksRead += entity.readers.length - next.readers.length;
    }
    if (entity.author?.id === id) {
      delete next.author;
      retained.authoredEntries++;
    }
    if (entity.organizer && 'userId' in entity.organizer && entity.organizer.userId === id) {
      delete next.organizer;
      delete next.organizerUser;
      retained.organizedEvents++;
    }
    return next;
  });

  // Bind the confirmation to the target and the displayed counts, ignoring routine session renewals.
  const revision = createHash('sha256').update(JSON.stringify({ id, removed, retained })).digest('hex');
  const preview: MemberDeletionPreview = { revision, removed, retained };
  function apply(expected?: string) {
    if (expected !== undefined && expected !== revision) {
      throw new HttpError(409, 'DELETION_CHANGED', 'Список связанных записей изменился. Проверьте его ещё раз.');
    }
    state.users = state.users.filter(member => member.id !== id);
    state.entities = entities;
    state.checklistMarks = marks;
    state.checklistItems = checklistItems;
    state.dayLogs = state.dayLogs.filter(log => log.owner !== id);
    state.dayItems = state.dayItems.filter(item => item.owner !== id);
    state.notes = state.notes.filter(note => note.owner !== id);
    for (const key of sessions) delete state.sessions[key];
    for (const key of links) delete state.telegramUsers[key];
    for (const key of requests) delete state.authRequests[key];
    if (policy && removed.permanentAccess) {
      policy.adminIds = policy.adminIds.filter(member => member !== id);
      policy.revision = randomUUID();
    }
    // Votes cascade in PostgreSQL and are pruned on commit by MemoryRepository.
    return sessions;
  }
  return { preview, apply };
}
