import type { Entity, Tag, User } from './shared/contracts.js';
import { normalizeTagName, tagNameKey } from './shared/tag-names.js';

type Member = Pick<User, 'id' | 'tags'>;
type Team = { participants: {user: Pick<User, 'id'>}[] };
const names = new Intl.Collator('ru', { numeric: true });

/** Each live member contributes at most one vote per interest. Never use embedded profile snapshots. */
export function teamTags(team: Team, profiles: ReadonlyMap<string, Member>): Tag[] {
  const counts = new Map<string, { tag: Tag; count: number }>();
  for (const id of new Set(team.participants.map(p => p.user.id))) {
    const seen = new Set<string>();
    for (const tag of profiles.get(id)?.tags ?? []) {
      const key = tagNameKey(tag.name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      if (entry) entry.count++;
      else counts.set(key, { tag: { id: tag.id, name: normalizeTagName(tag.name) }, count: 1 });
    }
  }
  return [...counts.values()].sort((a,b) => b.count - a.count || names.compare(a.tag.name,b.tag.name) || a.tag.id.localeCompare(b.tag.id))
    .map(entry => entry.tag);
}

// Keep the searchable card and detail in sync in the same transaction as the roster or profile.
export function refreshTeamTags(state: { users: Member[]; entities: Entity[] }) {
  const profiles = new Map(state.users.map(user => [user.id, user]));
  for (const entity of state.entities) {
    if (entity.type !== 'teams') continue;
    entity.category = '';
    entity.tags = teamTags(entity, profiles);
  }
}
