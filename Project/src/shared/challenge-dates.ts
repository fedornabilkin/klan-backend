// Earlier challenges did not store a zone. Use the same calendar as Klan's +03:00 imports.
export const defaultChallengeZone = 'Europe/Moscow';

export function challengeDay(value: string | Date, timeZone = defaultChallengeZone): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year:'numeric', month:'2-digit', day:'2-digit' }).format(date);
}
