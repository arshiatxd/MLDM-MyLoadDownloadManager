import { describe, expect, it } from 'vitest';
import {
  LANGUAGES,
  getAllTranslationKeys,
  getLanguageDir,
  hasLanguageKey,
  t,
  tCategory,
  tFileCategory,
  tPowerAction,
  tQueueMode,
} from '../src/shared/i18n';
import type { CategoryId, FileCategory, PowerAction, QueueMode } from '../src/shared/types';

describe('i18n translations', () => {
  it('supports all 9 featured languages with valid text direction', () => {
    const codes = LANGUAGES.map((l) => l.code);
    expect(codes).toEqual(['en', 'fa', 'ar', 'tr', 'es', 'fr', 'de', 'ru', 'zh']);
    expect(getLanguageDir('en')).toBe('ltr');
    expect(getLanguageDir('fa')).toBe('rtl');
    expect(getLanguageDir('ar')).toBe('rtl');
    expect(getLanguageDir('tr')).toBe('ltr');
    expect(getLanguageDir('zh')).toBe('ltr');
  });

  it('provides non-empty values for every translation key across all 9 languages', () => {
    const keys = getAllTranslationKeys();
    expect(keys.length).toBeGreaterThan(200);

    for (const lang of LANGUAGES) {
      for (const key of keys) {
        expect(hasLanguageKey(lang.code, key)).toBe(true);
        const val = t(lang.code, key);
        expect(val.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('interpolates template variables cleanly', () => {
    expect(t('en', 'statusDownloadingPct', { pct: 42 })).toBe('Downloading 42%');
    expect(t('fa', 'activeCount', { count: 3 })).toContain('3');
    expect(t('de', 'foundPartsTitle', { count: 5, name: 'archive.rar' })).toContain('archive.rar');
  });

  it('translates categories, file categories, power actions, and queue modes for all languages', () => {
    const categories: CategoryId[] = [
      'all',
      'active',
      'completed',
      'torrents',
      'images',
      'docs',
      'archives',
      'videos',
      'other',
    ];
    const fileCategories: FileCategory[] = [
      'videos',
      'images',
      'docs',
      'archives',
      'torrents',
      'other',
    ];
    const powerActions: PowerAction[] = ['off', 'shutdown', 'sleep', 'hibernate', 'exit'];
    const queueModes: QueueMode[] = ['parallel', 'sequential', 'parallel-equal'];

    for (const lang of LANGUAGES) {
      for (const c of categories) expect(tCategory(lang.code, c).length).toBeGreaterThan(0);
      for (const fc of fileCategories) expect(tFileCategory(lang.code, fc).length).toBeGreaterThan(0);
      for (const pa of powerActions) expect(tPowerAction(lang.code, pa).length).toBeGreaterThan(0);
      for (const qm of queueModes) expect(tQueueMode(lang.code, qm).length).toBeGreaterThan(0);
    }
  });
});
