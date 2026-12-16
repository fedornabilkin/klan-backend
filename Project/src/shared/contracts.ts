import type { AccessSummary } from './access.js';

export type Resource = 'users' | 'events' | 'teams' | 'challenges' | 'news' | 'feedback' | 'books' | 'rules';
export interface Tag { id: string; name: string }
export interface Location { city: string; country: string; lat: number | null; lng: number | null }
export interface ProfileEntry { id: string; text: string; date: string | null }
/** Old stored profiles and version-1 exports may still contain plain strings. */
export type ProfileEntryInput = string | ProfileEntry;
export interface ProfileTeamSummary { id: string; publicId?: number; title: string; description: string; memberCount: number }
export type TeamPosition = 'captain' | 'firstDeputy' | 'secondDeputy' | 'deputy';
export interface User {
  id: string; name: string; username?: string; role: 'admin' | 'member';
  firstName?: string; lastName?: string; middleName?: string; birthDate?: string | null;
  clanJoinedOn?: string | null;
  callsign?: string;
  hasActiveTeam?: boolean;
  isTeamLeader?: boolean;
  teamPosition?: TeamPosition | null;
  /** Returned only in the administrator's member list. */
  telegramLinked?: boolean;
  activeTeams?: ProfileTeamSummary[];
  publicId?: number;
  access?: AccessSummary;
  bio: string; location: Location; tags: Tag[]; initials: string; color: string;
  facts: ProfileEntryInput[]; interests: string[]; achievements: ProfileEntryInput[];
  stats: { events: number; challenges: number; books: number }; joinedAt: string;
}
export interface Item { id: string; name: string; quantity?: number }
export type TeamRole = 'captain' | 'deputy' | 'member';
export interface TeamChallengeSummary {
  members?: number; personalTarget?: number | null;
  id: string; publicId?: number; title: string; score: number; target: number | null; unit: string;
}
export type EventOrganizer = { userId: string } | { name: string };
export interface Participation { user: User; teamRole?: TeamRole; deputyOrder?: number; team?: { id: string; publicId?: number; title: string }; items?: Item[]; comment?: string; target?: number }
export interface ChallengeResult { user: User; date: string; value: number; team?: { id: string; publicId?: number; title: string } }
/** Imported values without a confirmed date are excluded from all result totals. */
export interface ChallengePendingResult { user: User; value: number; team?: { id: string; publicId?: number; title: string }; sourceCell: string; reason: string }
export interface LikeSummary { count: number; liked: boolean }
export interface Entity {
  bookAuthor?: string;
  likes?: LikeSummary;
  publicId?: number; participantCount?: number; teamCount?: number; readerCount?: number;
  id: string; type: Exclude<Resource, 'users'>; title: string; description: string;
  status: string; category: string; tags: Tag[]; createdAt: string;
  location?: Location; schedule?: { start: string; end: string; timeZone?: string }; cover?: string;
  participants: Participation[]; author?: User; motto?: string; content?: string;
  goal?: { target: number; unit: string; scope?: 'participant' }; results?: ChallengeResult[];
  teamChallenges?: TeamChallengeSummary[];
  activeTeamChallenges?: TeamChallengeSummary[];
  /** Visible team directory included with compact challenge details. */
  challengeTeams?: NonNullable<Participation['team']>[];
  pendingResults?: ChallengePendingResult[];
  readers?: User[]; capacity?: number | null; organizer?: EventOrganizer | null; organizerUser?: User;
}
export type UserIdentity = Pick<User, 'id' | 'publicId' | 'name' | 'firstName' | 'lastName' | 'callsign' | 'initials' | 'color' | 'hasActiveTeam' | 'isTeamLeader' | 'teamPosition'>;
export interface Activity { id: string; actor: UserIdentity & Pick<User, 'role'>; action: string; target?: { title: string; path: string; user?: UserIdentity }; createdAt: string }
export interface ListMeta { page: number; limit: number; total: number; pages: number }
export interface ListResponse<T> { data: T[]; meta: ListMeta }
export interface ApiResponse<T> { data: T }
export interface Dashboard {
  teamRanking?: {
    challenge: Pick<Entity, 'id' | 'publicId' | 'title'>;
    unit: string;
    leaders: (Pick<Entity, 'id' | 'publicId' | 'title'> & { score: number })[];
  } | null;
  activityTotal?: number;
  stats: { users: number; cities: number; events: number; challenges: number; teams: number };
  events: Entity[]; challenges: Entity[]; teams: Entity[]; activity: Activity[];
}
export interface ChallengePodium {
  id: string; publicId?: number; title: string; unit: string; finished: boolean;
  teams: { team: Pick<Entity, 'id' | 'publicId' | 'title'>; score: number }[];
  people: { user: UserIdentity; score: number }[];
}
export interface Statistics {
  users: number; cities: { name: string; count: number }[]; interests: { name: string; count: number }[];
  teams: { id: string; publicId?: number; title: string; count: number }[]; achievements: { name: string; count: number }[];
  challenges: ChallengePodium[];
  activity: { date: string; count: number }[];
}
