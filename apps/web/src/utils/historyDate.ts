import type { Translate } from '@/utils/savedCopyName';

/** When a history entry was made, as a member reads it: recent ones by day, older ones by date. */
export function formatHistoryDate(dateString: string, t: Translate): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const time = () => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

  if (diffDays === 0) return `${t('time.today')} at ${time()}`;
  if (diffDays === 1) return `${t('time.yesterday')} at ${time()}`;
  if (diffDays < 7) return t('time.daysAgo', { count: diffDays });
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  });
}
