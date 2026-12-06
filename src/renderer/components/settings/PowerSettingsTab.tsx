import { POWER_ACTION_LABELS } from '../../../shared/constants';
import { t, tPowerAction } from '../../../shared/i18n';
import type { AppSettings, PowerAction } from '../../../shared/types';
import { CustomSelect } from '../CustomSelect';

const POWER_ACTION_KEYS = Object.keys(POWER_ACTION_LABELS) as PowerAction[];

interface PowerSettingsTabProps {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function PowerSettingsTab({ settings, onUpdate }: PowerSettingsTabProps) {
  const lang = settings.language;
  const powerActionOptions = POWER_ACTION_KEYS.map((k) => ({
    value: k,
    label: tPowerAction(lang, k),
  }));

  return (
    <div className="space-y-5">
      <section>
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'sleepAutoShutdownTitle')}
        </h3>
        <div className="space-y-3">
          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.preventSleepDuringDownload}
              onChange={(e) => onUpdate({ preventSleepDuringDownload: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'preventSleepLabel')}</span>
          </label>

          <div>
            <label className="mb-1 block text-[var(--text-secondary)]">
              {t(lang, 'whenDownloadsFinishLabel')}
            </label>
            <CustomSelect
              value={settings.autoPowerAction}
              options={powerActionOptions}
              onChange={(v) => onUpdate({ autoPowerAction: v })}
              ariaLabel={t(lang, 'whenDownloadsFinishLabel')}
              className="w-full max-w-xs"
            />
          </div>
        </div>
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'appLifecycleTitle')}
        </h3>
        <div className="space-y-2.5">
          <div>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={settings.startOnStartup}
                onChange={(e) => onUpdate({ startOnStartup: e.target.checked })}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>{t(lang, 'startOnStartupLabel')}</span>
            </label>
            <p className="mt-0.5 pl-6 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'startOnStartupDesc')}
            </p>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.minimizeToTray}
              onChange={(e) => onUpdate({ minimizeToTray: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'minimizeToTrayLabel')}</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.autoResumeOnStart}
              onChange={(e) => onUpdate({ autoResumeOnStart: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'autoResumeOnStartLabel')}</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.autoCheckUpdates}
              onChange={(e) => onUpdate({ autoCheckUpdates: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'autoCheckUpdatesLabel')}</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2 pl-6 text-[var(--text-primary)]">
            <input
              type="checkbox"
              disabled={!settings.autoCheckUpdates}
              checked={!settings.hideUpdatePrompt}
              onChange={(e) => onUpdate({ hideUpdatePrompt: !e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'showUpdateReminderLabel')}</span>
          </label>
        </div>
      </section>
    </div>
  );
}

