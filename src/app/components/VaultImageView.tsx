import { Scan, ZoomIn, ZoomOut } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { validateVaultCatalogImagePath } from '../../core/vaultFiles';
import type { DesktopVaultApi, VaultImageReadStatus } from '../platform/desktop';
import { desktop } from '../platform/desktop';
import { t } from '../i18n';
import { TopBar } from './TopBar';
import { getWorkspaceSessionGeneration, subscribeWorkspaceSession } from '../workspace';
import { internalViewerForExtension } from '../platform/fileOpening';
import { usePane } from '../tabs';

const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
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
};

export type VaultImageViewBridge = Pick<DesktopVaultApi, 'identity'> &
  Partial<Pick<DesktopVaultApi, 'currentGeneration' | 'readCatalogImage' | 'subscribeGeneration'>>;

type ImageRequest = {
  path: string;
  vaultId: string;
  bridge: VaultImageViewBridge | null;
  generation: number | null;
  workspaceGeneration: number;
  attempt: number;
};

type ImageState =
  | { request: ImageRequest | null; status: 'loading' }
  | { request: ImageRequest; status: Exclude<VaultImageReadStatus, 'ready'> }
  | {
      request: ImageRequest;
      status: 'ready';
      url: string;
      bytes: number;
      generation: number;
      workspaceGeneration: number;
    };

function fileName(path: string): string {
  return path.split('/').at(-1) || path;
}

function mimeForPath(path: string): string {
  return MIME_BY_EXTENSION[path.split('/').at(-1)?.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && value >= 1024; index++) {
    value /= 1024;
    unit = units[index]!;
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)} ${unit}`;
}

function statusText(status: ImageState['status']): string {
  switch (status) {
    case 'loading':
      return t('vaultImage.loading');
    case 'notFound':
      return t('vaultCatalog.fileMissing');
    case 'blocked':
      return t('vaultCatalog.actionBlocked');
    case 'invalidResource':
      return t('vaultImage.invalid');
    case 'stale':
      return t('vaultCatalog.actionStale');
    case 'tooLarge':
      return t('vaultImage.tooLarge');
    case 'unavailable':
      return t('vaultCatalog.actionUnavailable');
    case 'failed':
      return t('settings.general.fileOpening.previewFailed');
    case 'ready':
      return '';
  }
}

export function VaultImageView({
  path,
  vaultId,
  vault,
}: {
  path: string;
  vaultId: string;
  vault?: VaultImageViewBridge | null;
}) {
  const pane = usePane();
  const rootRef = useRef<HTMLDivElement>(null);
  const bridge = vault === undefined ? (desktop?.vault ?? null) : vault;
  const subscribeGeneration = useCallback(
    (listener: () => void) => bridge?.subscribeGeneration?.(listener) ?? (() => {}),
    [bridge],
  );
  const readGeneration = useCallback(() => bridge?.currentGeneration?.() ?? null, [bridge]);
  const generation = useSyncExternalStore(subscribeGeneration, readGeneration, readGeneration);
  const workspaceGeneration = useSyncExternalStore(
    subscribeWorkspaceSession,
    getWorkspaceSessionGeneration,
    getWorkspaceSessionGeneration,
  );
  const [image, setImage] = useState<ImageState>({ request: null, status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(true);
  const [dimensions, setDimensions] = useState<{ url: string; width: number; height: number } | null>(null);
  const checkedPath = useMemo(() => validateVaultCatalogImagePath(path), [path]);
  const invalidResource = !checkedPath.ok || internalViewerForExtension(checkedPath.value) !== 'image';
  const request = useMemo<ImageRequest>(
    () => ({ path, vaultId, bridge, generation, workspaceGeneration, attempt }),
    [attempt, bridge, generation, path, vaultId, workspaceGeneration],
  );
  const label = fileName(path);

  useEffect(() => {
    let live = true;
    let objectUrl: string | null = null;
    const imageBridge = request.bridge;
    if (invalidResource) {
      return () => {
        live = false;
      };
    }
    if (!imageBridge || !imageBridge.readCatalogImage || request.generation === null) {
      return () => {
        live = false;
      };
    }

    const capturedGeneration = request.generation;
    const capturedWorkspaceGeneration = request.workspaceGeneration;
    const isCurrent = () =>
      live &&
      imageBridge.currentGeneration?.() === capturedGeneration &&
      getWorkspaceSessionGeneration() === capturedWorkspaceGeneration;
    void (async () => {
      try {
        const identity = await imageBridge.identity();
        if (!isCurrent()) return;
        if (identity.id !== request.vaultId) {
          setImage({ request, status: 'stale' });
          return;
        }
        const result = await imageBridge.readCatalogImage!(checkedPath.value, capturedGeneration);
        if (!isCurrent() || result.generation !== capturedGeneration) return;
        if (result.status !== 'ready') {
          setImage({ request, status: result.status });
          return;
        }
        if (!result.data) {
          setImage({ request, status: 'failed' });
          return;
        }
        if (result.data.byteLength > MAX_IMAGE_BYTES) {
          setImage({ request, status: 'tooLarge' });
          return;
        }
        const imageBytes = new Uint8Array(result.data.byteLength);
        imageBytes.set(result.data);
        objectUrl = URL.createObjectURL(new Blob([imageBytes.buffer], { type: mimeForPath(checkedPath.value) }));
        setImage({
          request,
          status: 'ready',
          url: objectUrl,
          bytes: result.data.byteLength,
          generation: capturedGeneration,
          workspaceGeneration: capturedWorkspaceGeneration,
        });
      } catch {
        if (isCurrent()) setImage({ request, status: 'failed' });
      }
    })();

    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [checkedPath, invalidResource, request]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (target instanceof Element &&
        target.closest('input, textarea, select, button, [contenteditable="true"], [role="textbox"]'))
    )
      return;
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      setFit(false);
      setZoom((value) => Math.min(5, Math.round((value + 0.1) * 10) / 10));
    } else if (event.key === '-' || event.key === '−') {
      event.preventDefault();
      setFit(false);
      setZoom((value) => Math.max(0.1, Math.round((value - 0.1) * 10) / 10));
    } else if (event.key === '0') {
      event.preventDefault();
      setFit(true);
      setZoom(1);
    } else if (event.key === '1') {
      event.preventDefault();
      setFit(false);
      setZoom(1);
    }
  };

  const currentImage =
    !invalidResource &&
    image.request === request &&
    image.status === 'ready' &&
    image.generation === generation &&
    image.workspaceGeneration === workspaceGeneration
      ? image
      : null;
  const visibleStatus: ImageState['status'] = invalidResource
    ? 'invalidResource'
    : !bridge || !bridge.readCatalogImage
      ? 'unavailable'
      : generation === null || image.request !== request
        ? 'loading'
        : image.status;
  const naturalWidth = dimensions?.url === currentImage?.url ? dimensions?.width ?? 0 : 0;
  const naturalHeight = dimensions?.url === currentImage?.url ? dimensions?.height ?? 0 : 0;

  return (
    <div
      ref={rootRef}
      className="view vault-image-view"
      role="region"
      tabIndex={0}
      aria-label={t('vaultImage.controls')}
      data-pane={pane}
      data-testid="vault-image-view"
      data-status={currentImage ? 'ready' : visibleStatus}
      onKeyDown={onKeyDown}
    >
      <TopBar>
        <span className="topbar-title" title={path}>{label}</span>
      </TopBar>
      <div className="vault-image-toolbar" aria-label={t('vaultImage.controls')}>
        <button
          type="button"
          className="icon-button"
          aria-label={t('vaultImage.zoomOut')}
          title={`${t('vaultImage.zoomOut')} (−)`}
          disabled={!currentImage}
          onClick={() => {
            setFit(false);
            setZoom((value) => Math.max(0.1, Math.round((value - 0.1) * 10) / 10));
          }}
        >
          <ZoomOut size={16} />
        </button>
        <span className="vault-image-zoom" data-testid="vault-image-zoom">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="icon-button"
          aria-label={t('vaultImage.zoomIn')}
          title={`${t('vaultImage.zoomIn')} (+)`}
          disabled={!currentImage}
          onClick={() => {
            setFit(false);
            setZoom((value) => Math.min(5, Math.round((value + 0.1) * 10) / 10));
          }}
        >
          <ZoomIn size={16} />
        </button>
        <button
          type="button"
          className={`button small vault-image-fit${fit ? ' is-active' : ''}`}
          aria-label={t('vaultImage.fit')}
          aria-pressed={fit}
          title={`${t('vaultImage.fit')} (0)`}
          disabled={!currentImage}
          onClick={() => {
            setFit(true);
            setZoom(1);
          }}
        >
          <Scan size={14} /> {t('vaultImage.fit')}
        </button>
        <button
          type="button"
          className="button small"
          aria-label={t('vaultImage.actualSize')}
          title={`${t('vaultImage.actualSize')} (1)`}
          disabled={!currentImage}
          onClick={() => {
            setFit(false);
            setZoom(1);
          }}
        >
          <span aria-hidden="true">1:1</span> {t('vaultImage.actualSize')}
        </button>
        {currentImage && (
          <span className="vault-image-metadata" data-testid="vault-image-metadata">
            {dimensions?.url === currentImage.url && (
              <span>{t('vaultImage.dimensions', { width: dimensions.width, height: dimensions.height })}</span>
            )}
            <span>{t('vaultImage.fileSize', { size: formatBytes(currentImage.bytes) })}</span>
          </span>
        )}
      </div>
      <div
        className={`vault-image-stage${fit ? ' is-fit' : ' is-zoomed'}`}
        data-testid="vault-image-stage"
        onPointerDown={() => rootRef.current?.focus({ preventScroll: true })}
      >
        {currentImage ? (
          <img
            key={currentImage.url}
            className={`vault-image-preview${fit ? ' is-fit' : ' is-zoomed'}`}
            src={currentImage.url}
            alt={label}
            data-testid="vault-image-preview"
            style={
              !fit && naturalWidth > 0
                ? { width: `${Math.round(naturalWidth * zoom)}px`, height: `${Math.round(naturalHeight * zoom)}px` }
                : undefined
            }
            onLoad={(event) =>
              setDimensions({
                url: currentImage.url,
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
            onError={() => setImage({ request, status: 'failed' })}
          />
        ) : (
          <div className="vault-image-status" role={visibleStatus === 'loading' ? 'status' : 'alert'}>
            <p>{statusText(visibleStatus)}</p>
            {(visibleStatus === 'failed' || visibleStatus === 'notFound') && (
              <button
                type="button"
                className="button small"
                data-testid="vault-image-retry"
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t('vaultImage.retry')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
