import { useEffect, useRef, useState } from 'react';
import { ChevronDown, FolderOpen, Globe, Puzzle, RotateCcw, Trash2 } from 'lucide-react';
import { FILE_CATEGORIES, formatBytes } from '../../../shared/constants';
import { LANGUAGES, t } from '../../../shared/i18n';
import type {
  AppLanguage,
  AppSettings,
  BridgeStatus,
  DirectoryValidationResult,
  DuplicatePolicy,
  FileCategory,
  InstalledBrowserInfo,
  MultiPartDefaultAction,
} from '../../../shared/types';
import { CustomSelect } from '../CustomSelect';
import { DirectoryStatusBanner } from '../DirectoryStatusBanner';
import { CategoryDirectoryRow } from './CategoryDirectoryRow';

const LANGUAGE_OPTIONS: Array<{ value: AppLanguage; label: string }> = LANGUAGES.map((l) => ({
  value: l.code,
  label: l.label,
}));

interface GeneralSettingsTabProps {
  settings: AppSettings;
  bridgeStatus: BridgeStatus | null;
  onUpdate: (patch: Partial<AppSettings>) => void;
}

export function GeneralSettingsTab({
  settings,
  bridgeStatus,
  onUpdate,
}: GeneralSettingsTabProps) {
  const lang = settings.language;
  const duplicatePolicyOptions: Array<{ value: DuplicatePolicy; label: string }> = [
    { value: 'auto-rename', label: t(lang, 'dupAutoRename') },
    { value: 'overwrite', label: t(lang, 'dupOverwrite') },
    { value: 'ask', label: t(lang, 'dupAsk') },
  ];
  const multipartDefaultOptions: Array<{ value: MultiPartDefaultAction; label: string }> = [
    { value: 'all', label: t(lang, 'multiPartAllAuto') },
    { value: 'single', label: t(lang, 'multiPartSingleOnly') },
  ];
  const [dirValidation, setDirValidation] = useState<DirectoryValidationResult | null>(null);
  const [checkingDir, setCheckingDir] = useState(false);
  const [cacheDirValidation, setCacheDirValidation] = useState<DirectoryValidationResult | null>(null);
  const [checkingCacheDir, setCheckingCacheDir] = useState(false);
  const [cacheClearStatus, setCacheClearStatus] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [addingExtension, setAddingExtension] = useState(false);
  const [browserMenuOpen, setBrowserMenuOpen] = useState(false);
  const [installedBrowsers, setInstalledBrowsers] = useState<InstalledBrowserInfo[] | null>(null);
  const [loadingBrowsers, setLoadingBrowsers] = useState(false);
  const [extensionInstallMsg, setExtensionInstallMsg] = useState<string | null>(null);
  const [extensionInstallPath, setExtensionInstallPath] = useState<string | null>(null);
  const browserPickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!browserMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (browserPickerRef.current && !browserPickerRef.current.contains(e.target as Node)) {
        setBrowserMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setBrowserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [browserMenuOpen]);

  useEffect(() => {
    let canceled = false;
    setCheckingDir(true);
    const timer = setTimeout(() => {
      void window.myload
        .validateDirectory(settings.defaultDownloadDir)
        .then((res) => {
          if (!canceled) setDirValidation(res);
        })
        .catch(() => {
          if (!canceled) setDirValidation(null);
        })
        .finally(() => {
          if (!canceled) setCheckingDir(false);
        });
    }, 200);
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [settings.defaultDownloadDir]);

  useEffect(() => {
    if (!settings.useDownloadCacheDir) {
      setCacheDirValidation(null);
      setCheckingCacheDir(false);
      return;
    }
    let canceled = false;
    setCheckingCacheDir(true);
    const timer = setTimeout(() => {
      void window.myload
        .validateDirectory(settings.downloadCacheDir)
        .then((res) => {
          if (!canceled) setCacheDirValidation(res);
        })
        .catch(() => {
          if (!canceled) setCacheDirValidation(null);
        })
        .finally(() => {
          if (!canceled) setCheckingCacheDir(false);
        });
    }, 200);
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [settings.useDownloadCacheDir, settings.downloadCacheDir]);

  const browseDefaultDir = async () => {
    const picked = await window.myload.selectFolder(settings.defaultDownloadDir);
    if (picked) {
      onUpdate({ defaultDownloadDir: picked });
    }
  };

  const browseCacheDir = async () => {
    const picked = await window.myload.selectFolder(
      settings.downloadCacheDir || settings.defaultDownloadDir
    );
    if (picked) {
      onUpdate({ downloadCacheDir: picked });
    }
  };

  const resetCacheDir = async () => {
    const defaultDir = await window.myload.getDefaultDownloadCacheDir();
    if (defaultDir) {
      onUpdate({ downloadCacheDir: defaultDir });
    }
  };

  const handleClearCache = async () => {
    if (clearingCache) return;
    setClearingCache(true);
    setCacheClearStatus(null);
    try {
      const res = await window.myload.clearDownloadCache();
      setCacheClearStatus(
        res.removedFiles === 0
          ? t(lang, 'cacheAlreadyClean')
          : t(lang, 'cacheClearedSummary', {
              count: res.removedFiles,
              size: formatBytes(res.freedBytes),
            })
      );
    } catch {
      setCacheClearStatus('Unable to clear cache folder.');
    } finally {
      setClearingCache(false);
    }
  };

  const toggleBrowserPicker = async () => {
    if (addingExtension) return;
    if (browserMenuOpen) {
      setBrowserMenuOpen(false);
      return;
    }
    setBrowserMenuOpen(true);
    setLoadingBrowsers(true);
    try {
      const list = await window.myload.getInstalledBrowsers();
      setInstalledBrowsers(list);
    } catch {
      setInstalledBrowsers([]);
    } finally {
      setLoadingBrowsers(false);
    }
  };

  const handleInstallIntoBrowser = async (browser?: InstalledBrowserInfo) => {
    if (addingExtension) return;
    setBrowserMenuOpen(false);
    setAddingExtension(true);
    setExtensionInstallMsg(null);
    try {
      const res = await window.myload.addExtensionToBrowser(browser?.id);
      setExtensionInstallMsg(res.message);
      setExtensionInstallPath(res.extensionDir);
    } catch {
      setExtensionInstallMsg('Unable to prepare browser extension folder.');
    } finally {
      setAddingExtension(false);
    }
  };

  const updateCategoryDir = (cat: FileCategory, nextPath: string) => {
    onUpdate({
      categoryDownloadDirs: {
        ...settings.categoryDownloadDirs,
        [cat]: nextPath,
      },
    });
  };

  return (
    <div className="space-y-5">
      <section>
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(settings.language, 'languageLabel')}
        </h3>
        <CustomSelect
          value={settings.language}
          options={LANGUAGE_OPTIONS}
          onChange={(v) => onUpdate({ language: v })}
          ariaLabel={t(settings.language, 'languageLabel')}
          className="w-full max-w-xs"
        />
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'downloadFolderSection')}
        </h3>

        <div
          role="radiogroup"
          aria-label={t(lang, 'downloadFolderSection')}
          className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          <button
            type="button"
            role="radio"
            aria-checked={settings.folderRoutingMode === 'single'}
            onClick={() => onUpdate({ folderRoutingMode: 'single' })}
            className={`rounded-xl border p-3 text-left transition-colors cursor-pointer ${
              settings.folderRoutingMode === 'single'
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 hover:bg-[var(--bg-hover)]'
            }`}
          >
            <div className="text-[13px] font-semibold text-[var(--text-primary)]">
              {t(lang, 'sameFolderTitle')}
            </div>
            <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'sameFolderDesc')}
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={settings.folderRoutingMode === 'per-category'}
            onClick={() => onUpdate({ folderRoutingMode: 'per-category' })}
            className={`rounded-xl border p-3 text-left transition-colors cursor-pointer ${
              settings.folderRoutingMode === 'per-category'
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 hover:bg-[var(--bg-hover)]'
            }`}
          >
            <div className="text-[13px] font-semibold text-[var(--text-primary)]">
              {t(lang, 'perCategoryTitle')}
            </div>
            <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'perCategoryDesc')}
            </div>
          </button>
        </div>

        {settings.folderRoutingMode === 'per-category' && (
          <div className="mb-1 text-[12px] font-medium text-[var(--text-secondary)]">
            {t(lang, 'fallbackFolderHint')}
          </div>
        )}

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={settings.defaultDownloadDir}
            onChange={(e) => onUpdate({ defaultDownloadDir: e.target.value })}
            aria-label={t(lang, 'downloadFolderSection')}
            className="ml-input h-9 flex-1"
          />
          <button
            type="button"
            onClick={() => void browseDefaultDir()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <FolderOpen className="h-4 w-4" />
            <span>{t(lang, 'browse')}</span>
          </button>
        </div>
        <DirectoryStatusBanner validation={dirValidation} checking={checkingDir} lang={lang} />

        {settings.folderRoutingMode === 'per-category' && (
          <div className="animate-menu-open mt-3 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3">
            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
              {t(lang, 'folderByTypeTitle')}
            </div>
            {FILE_CATEGORIES.map((cat) => (
              <CategoryDirectoryRow
                key={cat}
                lang={lang}
                category={cat}
                value={settings.categoryDownloadDirs?.[cat] ?? ''}
                defaultDownloadDir={settings.defaultDownloadDir}
                onChange={(nextPath) => updateCategoryDir(cat, nextPath)}
              />
            ))}
          </div>
        )}
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <div className="mb-2">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            {t(lang, 'cacheFolderTitle')}
          </h3>
          <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
            {t(lang, 'cacheFolderDesc')}
          </p>
        </div>

        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.useDownloadCacheDir}
              onChange={(e) => onUpdate({ useDownloadCacheDir: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'useCacheFolderLabel')}</span>
          </label>

          <div className="flex items-center gap-2">
            <input
              type="text"
              disabled={!settings.useDownloadCacheDir}
              value={settings.downloadCacheDir}
              onChange={(e) => onUpdate({ downloadCacheDir: e.target.value })}
              aria-label={t(lang, 'cacheFolderTitle')}
              className="ml-input h-9 flex-1 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <button
              type="button"
              disabled={!settings.useDownloadCacheDir}
              onClick={() => void browseCacheDir()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <FolderOpen className="h-4 w-4" />
              <span>{t(lang, 'browse')}</span>
            </button>
            <button
              type="button"
              disabled={!settings.useDownloadCacheDir}
              onClick={() => void resetCacheDir()}
              title={t(lang, 'reset')}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t(lang, 'reset')}</span>
            </button>
          </div>

          {settings.useDownloadCacheDir && (
            <DirectoryStatusBanner validation={cacheDirValidation} checking={checkingCacheDir} lang={lang} />
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              disabled={clearingCache}
              onClick={() => void handleClearCache()}
              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{clearingCache ? t(lang, 'clearingCache') : t(lang, 'clearUnusedCache')}</span>
            </button>
            {cacheClearStatus && (
              <span className="text-[12px] text-[var(--text-secondary)]">{cacheClearStatus}</span>
            )}
          </div>
        </div>
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'downloadBehaviorTitle')}
        </h3>
        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.alwaysUseDefaultDir}
              onChange={(e) => onUpdate({ alwaysUseDefaultDir: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'alwaysUseDefaultFolder')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.useCompactDownloadPopup}
              onChange={(e) => onUpdate({ useCompactDownloadPopup: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'compactPopupSetting')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.autoDownloadOnClick}
              onChange={(e) => onUpdate({ autoDownloadOnClick: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'autoDownloadOnClickSetting')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.showConfirmationDialog}
              onChange={(e) => onUpdate({ showConfirmationDialog: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'showConfirmManualSetting')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.showScheduleInPopup}
              onChange={(e) => onUpdate({ showScheduleInPopup: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'showSchedulePopupSetting')}</span>
          </label>
        </div>
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'multiPartTitle')}
        </h3>
        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.detectMultiPartEnabled}
              onChange={(e) => onUpdate({ detectMultiPartEnabled: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'scanMultiPartSetting')}</span>
          </label>
          <label
            className={`flex items-center gap-2.5 ${
              settings.detectMultiPartEnabled
                ? 'cursor-pointer text-[var(--text-primary)]'
                : 'cursor-not-allowed text-[var(--text-muted)]'
            }`}
          >
            <input
              type="checkbox"
              disabled={!settings.detectMultiPartEnabled}
              checked={!settings.multiPartDontAskAgain}
              onChange={(e) => onUpdate({ multiPartDontAskAgain: !e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'askMultiPartSetting')}</span>
          </label>
          {settings.detectMultiPartEnabled && settings.multiPartDontAskAgain && (
            <div className="pt-1 pl-6">
              <div className="mb-1 text-[12px] text-[var(--text-secondary)]">
                {t(lang, 'defaultMultiPartAction')}
              </div>
              <CustomSelect
                value={settings.multiPartDefaultAction}
                options={multipartDefaultOptions}
                onChange={(v) => onUpdate({ multiPartDefaultAction: v })}
                ariaLabel={t(lang, 'defaultMultiPartAction')}
                className="w-full max-w-sm"
              />
            </div>
          )}
        </div>
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'duplicateHandlingTitle')}
        </h3>
        <CustomSelect
          value={settings.duplicatePolicy}
          options={duplicatePolicyOptions}
          onChange={(v) => onUpdate({ duplicatePolicy: v })}
          ariaLabel={t(lang, 'duplicateHandlingTitle')}
          className="w-full max-w-xs"
        />
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <h3 className="mb-2 text-sm font-semibold text-[var(--text-primary)]">
          {t(lang, 'clipboardNotificationsTitle')}
        </h3>
        <div className="space-y-2">
          <div>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={settings.watchClipboard}
                onChange={(e) => onUpdate({ watchClipboard: e.target.checked })}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>{t(lang, 'autoFillClipboardSetting')}</span>
            </label>
            <p className="mt-0.5 pl-6 text-[12px] text-[var(--text-secondary)]">
              {t(lang, 'autoFillClipboardDesc')}
            </p>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.desktopNotifications}
              onChange={(e) => onUpdate({ desktopNotifications: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'desktopNotifySetting')}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.completionSound}
              onChange={(e) => onUpdate({ completionSound: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'completionChimeSetting')}</span>
          </label>
        </div>
      </section>

      <section className="border-t border-[var(--border-subtle)] pt-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
            <Globe className="h-4 w-4 text-[var(--accent-text)]" aria-hidden="true" />
            <span>{t(lang, 'browserIntegrationTitle')}</span>
          </h3>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${
              bridgeStatus?.running
                ? 'bg-[var(--success-soft)] text-[var(--success)]'
                : bridgeStatus?.error
                  ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                  : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
            }`}
          >
            {bridgeStatus?.running
              ? t(lang, 'listeningOnPort', { port: bridgeStatus.port })
              : bridgeStatus?.error
                ? t(lang, 'bridgeError')
                : t(lang, 'bridgeStopped')}
          </span>
        </div>

        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
          <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={settings.browserBridgeEnabled}
              onChange={(e) => onUpdate({ browserBridgeEnabled: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t(lang, 'enableBridgeSetting')}</span>
          </label>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-[var(--text-secondary)]">
              <span>{t(lang, 'bridgePortLabel')}</span>
              <input
                type="number"
                min={1024}
                max={65535}
                disabled={!settings.browserBridgeEnabled}
                value={settings.browserBridgePort}
                onChange={(e) =>
                  onUpdate({
                    browserBridgePort: Math.min(
                      65535,
                      Math.max(1024, Number(e.target.value) || 49173)
                    ),
                  })
                }
                className="ml-input h-8 !w-24 bg-[var(--bg-surface)]"
              />
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <div ref={browserPickerRef} className="relative">
                <button
                  type="button"
                  disabled={addingExtension}
                  aria-haspopup="menu"
                  aria-expanded={browserMenuOpen}
                  onClick={() => void toggleBrowserPicker()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 text-[12.5px] font-semibold text-[var(--accent-contrast)] hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
                >
                  <Puzzle className="h-4 w-4" aria-hidden="true" />
                  <span>{addingExtension ? t(lang, 'preparing') : t(lang, 'addToBrowser')}</span>
                  <ChevronDown className="h-3.5 w-3.5 opacity-85" aria-hidden="true" />
                </button>

                {browserMenuOpen && (
                  <div
                    role="menu"
                    aria-label={t(lang, 'installedBrowsers')}
                    className="animate-menu-open absolute left-0 top-full z-30 mt-1.5 w-64 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 shadow-xl"
                  >
                    <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                      {t(lang, 'installedBrowsers')}
                    </div>
                    {loadingBrowsers ? (
                      <div className="px-2.5 py-2 text-[12px] text-[var(--text-secondary)]">
                        {t(lang, 'detectingBrowsers')}
                      </div>
                    ) : installedBrowsers && installedBrowsers.length > 0 ? (
                      <div className="space-y-0.5">
                        {installedBrowsers.map((browser) => (
                          <button
                            key={browser.id}
                            type="button"
                            role="menuitem"
                            onClick={() => void handleInstallIntoBrowser(browser)}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                          >
                            <span className="truncate">{browser.name}</span>
                            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {browser.extensionsUrl}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="space-y-2 px-2.5 py-2 text-[12px] text-[var(--text-secondary)]">
                        <div>{t(lang, 'noChromiumDetected')}</div>
                        <button
                          type="button"
                          onClick={() => void handleInstallIntoBrowser()}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          {t(lang, 'syncOpenExtFolder')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => void window.myload.openExtensionFolder()}
                className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                <span>{t(lang, 'openExtensionFolder')}</span>
              </button>
            </div>
          </div>

          {extensionInstallMsg && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-primary)]">
              <div>{extensionInstallMsg}</div>
              {extensionInstallPath && (
                <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                  {extensionInstallPath}
                </div>
              )}
            </div>
          )}

          {bridgeStatus?.error && (
            <div className="text-[12px] text-[var(--danger)]">{bridgeStatus.error}</div>
          )}

          <ol className="list-decimal space-y-0.5 pl-4 text-[12px] text-[var(--text-secondary)]">
            <li>{t(lang, 'extStep1')}</li>
            <li>{t(lang, 'extStep2')}</li>
            <li>{t(lang, 'extStep3')}</li>
          </ol>
        </div>
      </section>
    </div>
  );
}

