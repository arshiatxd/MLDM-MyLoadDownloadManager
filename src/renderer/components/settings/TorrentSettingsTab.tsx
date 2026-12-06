import { Magnet, Shield } from 'lucide-react';
import type { AppSettings } from '../../../shared/types';
import { t } from '../../../shared/i18n';

interface TorrentSettingsTabProps {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function TorrentSettingsTab({ settings, onUpdate }: TorrentSettingsTabProps) {
  const lang = settings.language;
  return (
    <div className="space-y-5">
      <section>
        <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <Magnet className="h-4 w-4 text-[var(--accent-text)]" aria-hidden="true" />
          <span>{t(lang, 'bittorrentSettingsTitle')}</span>
        </h3>
        <div className="space-y-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
          <div>
            <label className="flex cursor-pointer items-center gap-2 font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={settings.torrentAnonymousMode}
                onChange={(e) => onUpdate({ torrentAnonymousMode: e.target.checked })}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <Shield
                className={`h-4 w-4 shrink-0 ${
                  settings.torrentAnonymousMode
                    ? 'text-[var(--success)]'
                    : 'text-[var(--text-secondary)]'
                }`}
                aria-hidden="true"
              />
              <span>{t(lang, 'torrentAnonDefault')}</span>
            </label>
            <p className="mt-0.5 pl-6 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'torrentAnonDesc')}
            </p>
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-3">
            <label className="flex cursor-pointer items-center gap-2 font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={settings.keepSeedingAfterComplete}
                onChange={(e) => onUpdate({ keepSeedingAfterComplete: e.target.checked })}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>{t(lang, 'keepSeedingLabel')}</span>
            </label>
            <p className="mt-0.5 pl-6 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'keepSeedingDesc')}
            </p>
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-3">
            <label className="flex cursor-pointer items-center gap-2 font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={settings.torrentSequentialDownload}
                onChange={(e) => onUpdate({ torrentSequentialDownload: e.target.checked })}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>{t(lang, 'sequentialTorrentLabel')}</span>
            </label>
            <p className="mt-0.5 pl-6 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'sequentialTorrentDesc')}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
