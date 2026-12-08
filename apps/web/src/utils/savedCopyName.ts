import type { SavedCopySummary } from '@/services/pages.service';

export type Translate = (key: string, values?: Record<string, unknown>) => string;

/** What a member reads as the name of a saved copy: what it is, not how it is stored. */
export function savedCopyName(copy: SavedCopySummary, t: Translate): string {
  const device = copy.deviceLabel ?? t('devices.unknownDevice');
  switch (copy.reason) {
    case 'ADOPTION':
      return t('savedCopies.name.adoption');
    case 'CHOICE':
      return t('savedCopies.name.choice');
    case 'DEVICE_MERGE':
      return t('savedCopies.name.device', { device });
    case 'OFFLINE_MERGE':
      return t('savedCopies.name.offline', { device });
    case 'RESTORE':
      return t('savedCopies.name.restore');
    case 'EXTERNAL_WRITE':
      return t('savedCopies.name.external');
    case 'QUICK_CAPTURE':
      return t('savedCopies.name.quickCapture');
    default: {
      const unknown: never = copy.reason;
      throw new Error(`Unknown saved copy reason ${String(unknown)}`);
    }
  }
}
