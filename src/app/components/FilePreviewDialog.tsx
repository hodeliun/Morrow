import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { StoredFile } from '../../storage/repository';
import type { WorkspaceSession } from '../../storage/session';
import type { InternalFileViewer } from '../platform/fileOpening';
import { closeDialog, getUi } from '../ui';
import { useTranslation } from '../i18n';
import { Dialog } from './primitives';
import {
  getWorkspaceSessionGeneration,
  isCurrentWorkspaceSession,
  subscribeWorkspaceSession,
} from '../workspace';

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
};

export function FilePreviewDialog({
  file,
  session,
  workspaceGeneration,
  viewer,
}: {
  file: StoredFile;
  session: WorkspaceSession;
  workspaceGeneration: number;
  viewer: InternalFileViewer;
}) {
  const { t } = useTranslation();
  const currentGeneration = useSyncExternalStore(
    subscribeWorkspaceSession,
    getWorkspaceSessionGeneration,
    getWorkspaceSessionGeneration,
  );
  const current = currentGeneration === workspaceGeneration && isCurrentWorkspaceSession(session, workspaceGeneration);
  const [preview, setPreview] = useState<{ data: ArrayBuffer; url: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const pdfShell = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (current) return;
    const dialog = getUi().dialog;
    if (
      dialog?.kind === 'filePreview' &&
      dialog.session === session &&
      dialog.workspaceGeneration === workspaceGeneration
    ) {
      closeDialog();
    }
  }, [current, session, workspaceGeneration]);

  useEffect(() => {
    if (!current || viewer === 'pdf' || viewer === 'text') return;
    const extension = file.meta.name.split('.').pop()?.toLowerCase() ?? '';
    const objectUrl = URL.createObjectURL(
      new Blob([file.data], { type: MIME_BY_EXTENSION[extension] ?? file.meta.type ?? 'application/octet-stream' }),
    );
    let live = true;
    queueMicrotask(() => {
      if (live) setPreview({ data: file.data, url: objectUrl });
    });
    return () => {
      live = false;
      URL.revokeObjectURL(objectUrl);
    };
  }, [current, file.data, file.meta.name, file.meta.type, viewer]);

  useEffect(() => {
    if (!current || viewer !== 'pdf' || !pdfShell.current) return;
    let live = true;
    let handle: { destroy(): Promise<void> } | null = null;
    void import('../editor/PdfView')
      .then(({ mountPdf }) =>
        mountPdf(pdfShell.current!, file.meta.id, false, session, () =>
          isCurrentWorkspaceSession(session, workspaceGeneration),
        ),
      )
      .then((mounted) => {
        if (!live) void mounted.destroy();
        else handle = mounted;
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
      void handle?.destroy();
    };
  }, [current, file.meta.id, session, viewer, workspaceGeneration]);

  if (!current) return null;

  const text = viewer === 'text' ? new TextDecoder().decode(file.data) : null;
  const url = preview?.data === file.data ? preview.url : null;
  return (
    <Dialog title={file.meta.name} size="large" className="file-preview-dialog" onClose={closeDialog}>
      {failed ? (
        <p role="status">{t('settings.general.fileOpening.previewFailed')}</p>
      ) : viewer === 'pdf' ? (
        <div className="file-preview-pdf" ref={pdfShell} aria-label={t('settings.general.fileOpening.pdfPreview')} />
      ) : viewer === 'text' ? (
        <pre className="file-preview-text">{text}</pre>
      ) : !url ? (
        <p role="status">{t('settings.general.fileOpening.loadingPreview')}</p>
      ) : viewer === 'image' ? (
        <img className="file-preview-image" src={url} alt={file.meta.name} onError={() => setFailed(true)} />
      ) : viewer === 'audio' ? (
        <audio className="file-preview-audio" controls src={url} onError={() => setFailed(true)} />
      ) : (
        <video className="file-preview-video" controls playsInline src={url} onError={() => setFailed(true)} />
      )}
    </Dialog>
  );
}
