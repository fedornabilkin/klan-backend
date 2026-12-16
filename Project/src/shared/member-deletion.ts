export interface MemberDeletionPreview {
  revision: string;
  removed: {
    sessions: number;
    checklistMarks: number;
    checklistMemberships: number;
    checklistPriorities: number;
    personalChecklistItems: number;
    challengeEntries: number;
    challengeResults: number;
    pendingResults: number;
    teamMemberships: number;
    eventEntries: number;
    eventItems: number;
    eventComments: number;
    booksRead: number;
    likes: number;
    notes: number;
    dayLogs: number;
    daySlots: number;
    dayItems: number;
    facts: number;
    achievements: number;
    interests: number;
    profileTags: number;
    telegramLinks: number;
    authRequests: number;
    permanentAccess: number;
  };
  retained: { sharedChecklistItems: number; authoredEntries: number; organizedEvents: number };
}
