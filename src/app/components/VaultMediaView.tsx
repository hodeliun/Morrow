import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { validateVaultCatalogMediaPath } from '../../core/vaultFiles';
import { encodePathForUrl } from '../../core/vault/paths';
import { desktop, nativeFileUrl } from '../platform/desktop';
import type { DesktopVaultApi, VaultFileActionStatus, VaultMediaReadStatus } from '../platform/desktop';
import { internalViewerForExtension } from '../platform/fileOpening';
import { t } from '../i18n';
import { getWorkspaceSessionGeneration, subscribeWorkspaceSession } from '../workspace';
import { discardMediaResourceTabForPane, usePane } from '../tabs';
import { TopBar } from './TopBar';

export type VaultMediaViewBridge = Pick<DesktopVaultApi, 'identity'> &
  Partial<Pick<
    DesktopVaultApi,
    | 'currentGeneration'
    | 'readCatalogMedia'
    | 'createCatalogMediaUrl'
    | 'revokeCatalogMediaUrl'
    | 'subscribeGeneration'
    | 'openFile'
  >>;

type MediaStatus = VaultMediaReadStatus | 'loading' | 'unsupported' | 'bridgeUnavailable';

type MediaLoad = {
  key: string;
  status: MediaStatus;
  url: string | null;
  size: number | null;
  capability: string | null;
};

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

function fileName(path: string): string {
  return path.split('/').at(-1) || path;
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

function statusText(status: MediaStatus): string {
  switch (status) {
    case 'loading':
      return t('vaultMedia.loading');
    case 'notFound':
      return t('vaultCatalog.fileMissing');
    case 'blocked':
      return t('vaultCatalog.actionBlocked');
    case 'invalidResource':
      return t('vaultMedia.invalid');
    case 'stale':
      return t('vaultCatalog.actionStale');
    case 'offlinePlaceholder':
      return t('vaultMedia.offlinePlaceholder');
    case 'unavailable':
      return t('vaultMedia.unavailable');
    case 'bridgeUnavailable':
      return t('vaultCatalog.actionUnavailable');
    case 'failed':
      return t('vaultMedia.failed');
    case 'unsupported':
      return t('vaultMedia.codecMissing');
    case 'ready':
      return '';
  }
}

function externalOpenText(status: VaultFileActionStatus | 'running'): string {
  if (status === 'running') return t('vaultMedia.openingExternally');
  switch (status) {
    case 'opened':
      return t('vaultMedia.openedExternally');
    case 'revealed':
      return t('vaultMedia.openedExternally');
    case 'notFound':
      return t('vaultCatalog.fileMissing');
    case 'blocked':
      return t('vaultCatalog.actionBlocked');
    case 'invalidResource':
      return t('vaultCatalog.invalidResource');
    case 'stale':
      return t('vaultCatalog.actionStale');
    case 'noAssociation':
      return t('vaultCatalog.noAssociation');
    case 'unavailable':
      return t('vaultCatalog.actionUnavailable');
    case 'failed':
      return t('vaultCatalog.actionFailed');
  }
}

function stopPlayer(player: HTMLMediaElement | null): void {
  if (!player) return;
  try {
    player.pause();
    player.removeAttribute('src');
    player.load();
  } catch {
    // Some web views reject load() while the element is already being removed.
  }
}

export function VaultMediaView({
  path,
  vaultId,
  vault,
}: {
  path: string;
  vaultId: string;
  vault?: VaultMediaViewBridge | null;
}) {
  const pane = usePane();
  const playerRef = useRef<HTMLMediaElement | null>(null);
  const mediaCapabilityRef = useRef<{
    capability: string;
    revoke: (capability: string) => Promise<void>;
  } | null>(null);
  const revokeMediaCapability = useCallback((expected?: string | null) => {
    const active = mediaCapabilityRef.current;
    if (!active || (expected && active.capability !== expected)) return;
    mediaCapabilityRef.current = null;
    void active.revoke(active.capability).catch(() => undefined);
  }, []);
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
  const [attempt, setAttempt] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [load, setLoad] = useState<MediaLoad>({
    key: '',
    status: 'loading',
    url: null,
    size: null,
    capability: null,
  });
  const [externalOpen, setExternalOpen] = useState<{
    key: string;
    status: VaultFileActionStatus | 'running';
  } | null>(null);
  const checkedPath = useMemo(() => validateVaultCatalogMediaPath(path), [path]);
  const viewer = checkedPath.ok ? internalViewerForExtension(checkedPath.value) : null;
  const kind = viewer === 'audio' || viewer === 'video' ? viewer : null;
  const loadKey = JSON.stringify([checkedPath.ok ? checkedPath.value : null, kind, vaultId, generation, workspaceGeneration, attempt]);

  useEffect(() => {
    let live = true;
    const capturedGeneration = generation;
    const capturedWorkspaceGeneration = workspaceGeneration;
    const current = () =>
      live &&
      capturedGeneration !== null &&
      bridge?.currentGeneration?.() === capturedGeneration &&
      getWorkspaceSessionGeneration() === capturedWorkspaceGeneration;
    const cleanup = () => {
      live = false;
      revokeMediaCapability();
      stopPlayer(playerRef.current);
      playerRef.current = null;
    };

    if (!checkedPath.ok || !kind || !bridge?.readCatalogMedia || capturedGeneration === null) return cleanup;

    void (async () => {
      try {
        const identity = await bridge.identity();
        if (!current()) return;
        if (identity.id !== vaultId) {
          setLoad({ key: loadKey, status: 'stale', url: null, size: null, capability: null });
          discardMediaResourceTabForPane(pane);
          return;
        }
        const result = await bridge.readCatalogMedia!(checkedPath.value, capturedGeneration);
        if (!current()) return;
        if (result.generation !== capturedGeneration || result.status === 'stale') {
          setLoad({ key: loadKey, status: 'stale', url: null, size: null, capability: null });
          discardMediaResourceTabForPane(pane);
          return;
        }
        if (result.status !== 'ready') {
          setLoad({ key: loadKey, status: result.status, url: null, size: null, capability: null });
          return;
        }
        let url = `${nativeFileUrl('vault', encodePathForUrl(checkedPath.value))}?generation=${capturedGeneration}`;
        let capability: string | null = null;
        if (bridge.createCatalogMediaUrl && bridge.revokeCatalogMediaUrl) {
          const issued = await bridge.createCatalogMediaUrl(checkedPath.value, capturedGeneration);
          if (!current()) {
            void bridge.revokeCatalogMediaUrl(issued.capability).catch(() => undefined);
            return;
          }
          url = issued.url;
          capability = issued.capability;
          mediaCapabilityRef.current = {
            capability,
            revoke: bridge.revokeCatalogMediaUrl,
          };
        }
        setLoad({ key: loadKey, status: 'ready', url, size: result.size, capability });
      } catch {
        if (current()) setLoad({ key: loadKey, status: 'failed', url: null, size: null, capability: null });
      }
    })();

    return cleanup;
  }, [bridge, checkedPath, generation, kind, loadKey, pane, revokeMediaCapability, vaultId, workspaceGeneration]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') playerRef.current?.pause();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    player.playbackRate = playbackRate;
    player.volume = volume;
  }, [load, playbackRate, volume]);

  const visibleStatus: MediaStatus = !checkedPath.ok || !kind
    ? 'invalidResource'
    : !bridge || !bridge.readCatalogMedia || generation === null
      ? 'bridgeUnavailable'
      : load.key !== loadKey
        ? 'loading'
        : load.status;
  const currentMedia =
    visibleStatus === 'ready' && load.key === loadKey && load.status === 'ready' && load.url
      ? load
      : null;
  const externalOpenStatus = externalOpen?.key === loadKey ? externalOpen.status : null;
  const showExternalOpen =
    (visibleStatus === 'offlinePlaceholder' || visibleStatus === 'unsupported') &&
    Boolean(bridge?.openFile);

  const openExternally = async () => {
    if (!checkedPath.ok || !bridge?.openFile || generation === null) return;
    const requestedGeneration = generation;
    const requestedWorkspaceGeneration = workspaceGeneration;
    const requestKey = loadKey;
    setExternalOpen({ key: requestKey, status: 'running' });
    try {
      const identity = await bridge.identity();
      if (
        identity.id !== vaultId ||
        bridge.currentGeneration?.() !== requestedGeneration ||
        getWorkspaceSessionGeneration() !== requestedWorkspaceGeneration
      ) {
        setExternalOpen({ key: requestKey, status: 'stale' });
        return;
      }
      const result = await bridge.openFile(checkedPath.value, undefined, requestedGeneration);
      if (
        result.generation !== requestedGeneration ||
        bridge.currentGeneration?.() !== requestedGeneration ||
        getWorkspaceSessionGeneration() !== requestedWorkspaceGeneration
      ) {
        setExternalOpen({ key: requestKey, status: 'stale' });
        return;
      }
      setExternalOpen({ key: requestKey, status: result.status });
    } catch {
      setExternalOpen({ key: requestKey, status: 'failed' });
    }
  };

  return (
    <div
      className="view vault-media-view"
      role="region"
      tabIndex={0}
      aria-label={t('vaultMedia.controls')}
      data-pane={pane}
      data-testid="vault-media-view"
      data-status={currentMedia ? 'ready' : visibleStatus}
    >
      <TopBar>
        <span className="topbar-title" title={currentMedia ? path : undefined}>
          {fileName(path)}
        </span>
      </TopBar>
      {currentMedia && (
        <div className="vault-media-toolbar" aria-label={t('vaultMedia.controls')}>
          <label className="vault-media-control">
            <span>{t('vaultMedia.speed')}</span>
            <select
              aria-label={t('vaultMedia.speed')}
              data-testid="vault-media-speed"
              value={playbackRate}
              onChange={(event) => setPlaybackRate(Number(event.currentTarget.value))}
            >
              {PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>{rate}×</option>
              ))}
            </select>
          </label>
          <label className="vault-media-control vault-media-volume">
            <span>{t('vaultMedia.volume')}</span>
            <input
              aria-label={t('vaultMedia.volume')}
              data-testid="vault-media-volume"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(event) => setVolume(Number(event.currentTarget.value))}
            />
          </label>
          {typeof currentMedia.size === 'number' && (
            <span className="vault-media-size" data-testid="vault-media-size">
              {formatBytes(currentMedia.size)}
            </span>
          )}
        </div>
      )}
      <div className="vault-media-stage" data-testid="vault-media-stage">
        {currentMedia && kind ? (
          kind === 'audio' ? (
            <audio
              ref={(element) => { if (element) playerRef.current = element; }}
              className="vault-media-player vault-media-player-audio"
              src={currentMedia.url!}
              controls
              preload="metadata"
              data-testid="vault-media-player"
              onError={(event) => {
                const code = event.currentTarget.error?.code;
                revokeMediaCapability(load.capability);
                setLoad((previous) => ({
                  ...previous,
                  capability: null,
                  status: code === 4
                    ? 'unsupported'
                    : 'failed',
                }));
              }}
            />
          ) : (
            <video
              ref={(element) => { if (element) playerRef.current = element; }}
              className="vault-media-player vault-media-player-video"
              src={currentMedia.url!}
              controls
              playsInline
              preload="metadata"
              data-testid="vault-media-player"
              onError={(event) => {
                const code = event.currentTarget.error?.code;
                revokeMediaCapability(load.capability);
                setLoad((previous) => ({
                  ...previous,
                  capability: null,
                  status: code === 4
                    ? 'unsupported'
                    : 'failed',
                }));
              }}
            />
          )
        ) : (
          <div className="vault-media-status" role={visibleStatus === 'loading' ? 'status' : 'alert'}>
            <p>{statusText(visibleStatus)}</p>
            {showExternalOpen && (
              <>
                <button
                  type="button"
                  className="button small"
                  data-testid="vault-media-open-external"
                  disabled={externalOpenStatus === 'running'}
                  onClick={() => void openExternally()}
                >
                  {externalOpenStatus === 'running'
                    ? t('vaultMedia.openingExternally')
                    : t('vaultMedia.openExternally')}
                </button>
                {externalOpenStatus && externalOpenStatus !== 'running' && (
                  <p role="status" data-testid="vault-media-open-result">
                    {externalOpenText(externalOpenStatus)}
                  </p>
                )}
              </>
            )}
            {(visibleStatus === 'notFound' || visibleStatus === 'failed' || visibleStatus === 'unsupported') && (
              <button type="button" className="button small" data-testid="vault-media-retry" onClick={() => setAttempt((value) => value + 1)}>
                {t('vaultMedia.retry')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
