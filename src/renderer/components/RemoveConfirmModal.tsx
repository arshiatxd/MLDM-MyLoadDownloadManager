import { useEffect, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { t } from '../../shared/i18n';
import type { AppLanguage } from '../../shared/types';

interface RemoveConfirmModalProps {
  lang: AppLanguage;
  open: boolean;
  count: number;
  defaultDeleteFiles: boolean;
  onClose: () => void;
  onConfirm: (deleteFiles: boolean) => void;
}

export function RemoveConfirmModal({
  lang,
  open,
  count,
  defaultDeleteFiles,
  onClose,
  onConfirm,
}: RemoveConfirmModalProps) {
  const [deleteFiles, setDeleteFiles] = useState(defaultDeleteFiles);

  useEffect(() => {
    if (open) setDeleteFiles(defaultDeleteFiles);
  }, [open, defaultDeleteFiles]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'Enter') {
        const tag = document.activeElement?.tagName.toLowerCase();
        if (tag !== 'button') {
          e.preventDefault();
          onConfirm(deleteFiles);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, deleteFiles, onClose, onConfirm]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remove-modal-title"
    >
      <div className="animate-modal-in w-full max-w-sm rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-[var(--danger)]">
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            <h2 id="remove-modal-title" className="text-base font-semibold text-[var(--text-primary)]">
              {count > 1 ? t(lang, 'removeTitleMany', { count }) : t(lang, 'removeTitleOne')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cancel removal"
            className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mb-3 text-[13px] text-[var(--text-secondary)]">
          {t(lang, 'removeBody')}
        </p>

        <label className="mb-5 flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 text-[13px] text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={deleteFiles}
            onChange={(e) => setDeleteFiles(e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
          />
          <span>{t(lang, 'removeDeleteFiles')}</span>
        </label>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            {t(lang, 'cancel')}
          </button>
          <button
            type="button"
            onClick={() => onConfirm(deleteFiles)}
            className="h-9 rounded-md bg-[var(--accent)] px-4 text-[13px] font-semibold text-[var(--accent-contrast)] hover:bg-[var(--accent-hover)]"
          >
            {count > 1 ? t(lang, 'removeAllCount', { count }) : t(lang, 'remove')}
          </button>
        </div>
      </div>
    </div>
  );
}

