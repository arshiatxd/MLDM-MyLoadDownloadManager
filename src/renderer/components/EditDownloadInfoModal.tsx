import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, FolderOpen, Pencil, Play, Save, X } from 'lucide-react';
import { hasUnsafeFileNameWarning } from '../../shared/constants';
import { t } from '../../shared/i18n';
import type {
  AppLanguage,
  DirectoryValidationResult,
  DownloadItem,
  EditDownloadInfoRequest,
} from '../../shared/types';
import { DirectoryStatusBanner } from './DirectoryStatusBanner';

interface EditDownloadInfoModalProps {
  lang: AppLanguage;
  item: DownloadItem | null;
  recentDirs: string[];
  onClose: () => void;
  onSave: (
    id: string,
    patch: EditDownloadInfoRequest,
    resumeAfterEdit: boolean
  ) => Promise<void>;
}

export function EditDownloadInfoModal({
  lang,
  item,
  recentDirs,
  onClose,
  onSave,
}: EditDownloadInfoModalProps) {
  const [source, setSource] = useState('');
  const [referrerUrl, setReferrerUrl] = useState('');
  const [name, setName] = useState('');
  const [saveDir, setSaveDir] = useState('');
  const [resetProgress, setResetProgress] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dirValidation, setDirValidation] = useState<DirectoryValidationResult | null>(null);
  const [checkingDir, setCheckingDir] = useState(false);

  useEffect(() => {
    if (!item) return;
    setSource(item.source);
    setReferrerUrl(item.referrerUrl ?? '');
    setName(item.name);
    setSaveDir(item.saveDir);
    setResetProgress(false);
    setSaving(false);
    setErrorMsg(null);
    setDirValidation(null);
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [item, onClose]);

  useEffect(() => {
    if (!item) return;
    const trimmed = saveDir.trim();
    if (!trimmed) {
      setDirValidation(null);
      setCheckingDir(false);
      return;
    }
    let canceled = false;
    setCheckingDir(true);
    const remainingBytes =
      item.totalBytes !== null
        ? Math.max(0, item.totalBytes - (resetProgress ? 0 : item.downloadedBytes))
        : null;
    const timer = setTimeout(() => {
      void window.myload
        .validateDirectory(trimmed, remainingBytes)
        .then((res) => {
          if (!canceled) setDirValidation(res);
        })
        .catch(() => {
          if (!canceled) setDirValidation(null);
        })
        .finally(() => {
          if (!canceled) setCheckingDir(false);
        });
    }, 180);
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [item, saveDir, resetProgress]);

  const fileNameWarning = useMemo(() => {
    const trimmed = name.trim();
    return trimmed ? hasUnsafeFileNameWarning(trimmed) : null;
  }, [name]);

  if (!item) return null;

  const isActive =
    item.status === 'downloading' ||
    item.status === 'probing' ||
    item.status === 'queued' ||
    item.status === 'seeding';
  const sourceChanged = source.trim() !== item.source;
  const canSubmit =
    !saving &&
    source.trim().length > 0 &&
    name.trim().length > 0 &&
    saveDir.trim().length > 0 &&
    dirValidation?.valid !== false;

  const handleBrowseFolder = async () => {
    const picked = await window.myload.selectFolder(saveDir.trim() || item.saveDir);
    if (picked) {
      setSaveDir(picked);
      setErrorMsg(null);
    }
  };

  const handleSubmit = async (resumeAfterEdit: boolean) => {
    if (!canSubmit) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSave(
        item.id,
        {
          source: source.trim(),
          referrerUrl: item.kind === 'http' ? referrerUrl.trim() || undefined : undefined,
          name: name.trim(),
          saveDir: saveDir.trim(),
          resetProgress: sourceChanged && item.downloadedBytes > 0 ? resetProgress : false,
        },
        resumeAfterEdit
      );
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-download-info-title"
      onClick={onClose}
    >
      <div
        className="animate-modal-in w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Pencil className="h-4 w-4 text-[var(--accent-text)]" aria-hidden="true" />
            <h2
              id="edit-download-info-title"
              className="text-base font-semibold text-[var(--text-primary)]"
            >
              {t(lang, 'editInfoTitle')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t(lang, 'close')}
            className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit(true);
          }}
          className="space-y-3.5 px-5 py-4 text-[13px]"
        >
          <div>
            <label
              htmlFor="edit-download-source"
              className="mb-1.5 block font-medium text-[var(--text-secondary)]"
            >
              {t(lang, 'downloadUrlLabel')}
            </label>
            <textarea
              id="edit-download-source"
              rows={2}
              autoFocus
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setErrorMsg(null);
              }}
              className="ml-input w-full resize-y font-mono text-[12px]"
            />
          </div>

          {item.kind === 'http' && (
            <div>
              <label
                htmlFor="edit-download-referrer"
                className="mb-1.5 block font-medium text-[var(--text-secondary)]"
              >
                {t(lang, 'referrerUrlLabel')}
              </label>
              <input
                id="edit-download-referrer"
                type="text"
                value={referrerUrl}
                onChange={(e) => {
                  setReferrerUrl(e.target.value);
                  setErrorMsg(null);
                }}
                placeholder="https://example.com/page"
                className="ml-input h-9 font-mono text-[12px]"
              />
            </div>
          )}

          {sourceChanged && item.downloadedBytes > 0 && item.kind === 'http' && (
            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2 text-xs text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={resetProgress}
                onChange={(e) => setResetProgress(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              <span>{t(lang, 'resetProgressLabel')}</span>
            </label>
          )}

          <div>
            <label
              htmlFor="edit-download-name"
              className="mb-1.5 block font-medium text-[var(--text-secondary)]"
            >
              {t(lang, 'fileName')}
            </label>
            <input
              id="edit-download-name"
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setErrorMsg(null);
              }}
              className="ml-input h-9 text-xs"
            />
            {fileNameWarning && (
              <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--warning)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{fileNameWarning}</span>
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="edit-download-savedir"
              className="mb-1.5 block font-medium text-[var(--text-secondary)]"
            >
              {t(lang, 'saveDirectoryLabel')}
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  id="edit-download-savedir"
                  type="text"
                  list="edit-recent-download-dirs"
                  value={saveDir}
                  onChange={(e) => {
                    setSaveDir(e.target.value);
                    setErrorMsg(null);
                  }}
                  className="ml-input h-9 text-xs"
                />
                <datalist id="edit-recent-download-dirs">
                  {recentDirs.map((dir) => (
                    <option key={dir} value={dir} />
                  ))}
                </datalist>
              </div>
              <button
                type="button"
                onClick={() => void handleBrowseFolder()}
                title={t(lang, 'browse')}
                aria-label={t(lang, 'browse')}
                className="inline-flex h-9 w-10 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <DirectoryStatusBanner
              lang={lang}
              validation={dirValidation}
              checking={checkingDir}
              compact
            />
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-[var(--danger)]/50 bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="h-9 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              {t(lang, 'cancel')}
            </button>
            {isActive ? (
              <button
                type="submit"
                disabled={!canSubmit}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{saving ? t(lang, 'savingLabel') : t(lang, 'saveChangesBtn')}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={() => void handleSubmit(false)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{saving ? t(lang, 'savingLabel') : t(lang, 'saveChangesBtn')}</span>
                </button>
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{saving ? t(lang, 'savingLabel') : t(lang, 'saveAndResumeBtn')}</span>
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
