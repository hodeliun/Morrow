import { ArrowLeft, ArrowRight, Eraser, ExternalLink, Globe, RotateCw, ShieldAlert } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeBrowserAddress } from '../browserAddress';
import { browserTabLifecycle } from '../browserTabLifecycle';
import { getBrowserTabState, updateBrowserTabState, useBrowserTabState } from '../browserTabState';
import { t } from '../i18n';
import { desktop } from '../platform/desktop';
import { confirmAction, toast, useUi } from '../ui';

function boundsFor(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

export function BrowserTab({ id }: { id: string }) {
  const session = useBrowserTabState(id);
  const suspended = useRef(session.suspended);
  useLayoutEffect(() => {
    suspended.current = session.suspended;
  }, [session.suspended]);
  const ui = useUi();
  const coveredByDialog = Boolean(ui.dialog || ui.confirm);
  const host = useRef<HTMLDivElement>(null);
  const owner = useMemo(() => ({}), []);
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const [clearingData, setClearingData] = useState(false);
  const address = addressDraft ?? session.address;
  const api =
    desktop && ['win32', 'darwin', 'linux'].includes(desktop.platform) ? desktop.browserTabs : undefined;
  const restrictionMessage = session.restriction
    ? {
        popupBlocked: t('browserTab.popupBlocked'),
        permissionDenied: t('browserTab.permissionDenied'),
        downloadBlocked: t('browserTab.downloadBlocked'),
        downloadBlockedSession: t('browserTab.downloadBlockedSession'),
      }[session.restriction]
    : null;

  useLayoutEffect(() => {
    const element = host.current;
    if (!element || !api) return;
    let stopped = false;
    const showOrOpen = () => {
      const bounds = boundsFor(element);
      if (bounds.width <= 0 || bounds.height <= 0) {
        void browserTabLifecycle.hide(api, id, owner).catch(() => undefined);
        return;
      }
      const existingAddress = getBrowserTabState(id).address;
      void browserTabLifecycle
        .show(api, id, owner, existingAddress || null, bounds, {
          suspended: suspended.current,
          blocked: coveredByDialog,
        })
        .then((url) => {
          if (!stopped && url && browserTabLifecycle.isCurrentOwner(id, owner)) {
            setAddressDraft(null);
            updateBrowserTabState(id, { address: url, error: null });
          }
        })
        .catch((error: unknown) => {
          if (!stopped && browserTabLifecycle.isCurrentOwner(id, owner))
            updateBrowserTabState(id, { error: String(error) });
        });
    };
    showOrOpen();
    const observer = new ResizeObserver(showOrOpen);
    observer.observe(element);
    window.addEventListener('resize', showOrOpen);
    return () => {
      stopped = true;
      observer.disconnect();
      window.removeEventListener('resize', showOrOpen);
      void browserTabLifecycle.hide(api, id, owner).catch(() => undefined);
    };
  }, [api, id, owner, coveredByDialog]);

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (browserTabLifecycle.isVaultSwitchFenced()) return;
    const result = normalizeBrowserAddress(address);
    if (!result.ok) {
      updateBrowserTabState(id, { error: t('browserTab.invalidAddress') });
      return;
    }
    if (!api) {
      if (desktop) {
        updateBrowserTabState(id, {
          address: result.url,
          title: null,
          error: null,
          restriction: null,
          suspended: false,
        });
        void openExternally(result.url);
      } else updateBrowserTabState(id, { error: t('browserTab.unavailable') });
      return;
    }
    const element = host.current;
    if (!element) return;
    const bounds = boundsFor(element);
    if (bounds.width <= 0 || bounds.height <= 0) {
      updateBrowserTabState(id, { error: t('browserTab.unavailable') });
      return;
    }
    setAddressDraft(result.url);
    updateBrowserTabState(id, {
      address: result.url,
      title: null,
      error: null,
      restriction: null,
      suspended: false,
    });
    void browserTabLifecycle
      .navigate(api, id, owner, result.url, bounds)
      .then((url) => {
        if (url && browserTabLifecycle.isCurrentOwner(id, owner)) {
          setAddressDraft(null);
          updateBrowserTabState(id, { address: url, error: null });
        }
      })
      .catch((error: unknown) => {
        if (browserTabLifecycle.isCurrentOwner(id, owner))
          updateBrowserTabState(id, { error: String(error) });
      });
  };

  const openExternally = async (url = session.address) => {
    if (!desktop || !url) return;
    try {
      await desktop.openExternal(url);
      updateBrowserTabState(id, { error: null });
      toast(t('browserTab.externalSent'));
    } catch {
      updateBrowserTabState(id, { error: t('browserTab.externalOpenFailed') });
    }
  };

  const requestClearData = () => {
    if (!api || !session.address || session.suspended || clearingData) return;
    confirmAction({
      title: t('browserTab.clearDataTitle'),
      body: t('browserTab.clearDataBody'),
      details: [t('browserTab.clearDataScope')],
      confirmLabel: t('browserTab.clearDataConfirm'),
      danger: true,
      onConfirm: async () => {
        setClearingData(true);
        try {
          await api.clearData(id);
          toast(t('browserTab.clearDataRequested'));
        } catch {
          toast(t('browserTab.clearDataFailed'), { tone: 'error' });
        } finally {
          setClearingData(false);
        }
      },
    });
  };

  const run = (action: 'back' | 'forward' | 'reload') => {
    if (!api || !session.address || session.suspended) return;
    void browserTabLifecycle.command(api, id, owner, action).catch((error: unknown) => {
      if (browserTabLifecycle.isCurrentOwner(id, owner))
        updateBrowserTabState(id, { error: String(error) });
    });
  };

  return (
    <div className="view browser-tab">
      <div className="browser-toolbar">
        <button
          type="button"
          className="icon-button"
          aria-label={t('browserTab.back')}
          title={t('browserTab.back')}
          disabled={!api || !session.address || session.suspended}
          onClick={() => run('back')}
        >
          <ArrowLeft size={15} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t('browserTab.forward')}
          title={t('browserTab.forward')}
          disabled={!api || !session.address || session.suspended}
          onClick={() => run('forward')}
        >
          <ArrowRight size={15} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t('browserTab.reload')}
          title={t('browserTab.reload')}
          disabled={!api || !session.address || session.suspended}
          onClick={() => run('reload')}
        >
          <RotateCw size={14} />
        </button>
        <form className="browser-address-form" onSubmit={submit}>
          <Globe size={14} aria-hidden="true" />
          <input
            aria-label={t('browserTab.address')}
            placeholder={t('browserTab.addressPlaceholder')}
            value={address}
            onChange={(event) => setAddressDraft(event.currentTarget.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <button type="submit" className="button browser-go" disabled={!api && !desktop}>
            {t(session.suspended ? 'browserTab.resume' : 'browserTab.go')}
          </button>
        </form>
        <button
          type="button"
          className="icon-button"
          aria-label={t('browserTab.openExternal')}
          title={t('browserTab.openExternal')}
          disabled={!desktop || !session.address}
          onClick={() => void openExternally()}
        >
          <ExternalLink size={15} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t('browserTab.clearData')}
          title={t('browserTab.clearData')}
          disabled={!api || !session.address || session.suspended || clearingData}
          onClick={requestClearData}
        >
          <Eraser size={15} />
        </button>
      </div>
      {api && (
        <div className="browser-site-policy" role="note">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t('browserTab.sitePolicy')}</span>
        </div>
      )}
      {restrictionMessage && (
        <div className="browser-restriction" role="status" aria-live="polite">
          {restrictionMessage}
        </div>
      )}
      {session.error && (
        <div className="browser-error" role="status">
          {session.error}
        </div>
      )}
      <div ref={host} className="browser-host" aria-label={t('browserTab.content')}>
        {session.suspended ? (
          <div className="browser-suspended" role="status">
            <Globe size={22} />
            <span>{t('browserTab.suspended')}</span>
          </div>
        ) : !session.address ? (
          <div className="browser-empty">
            <Globe size={22} />
            <span>{api ? t('browserTab.prompt') : t('browserTab.unavailable')}</span>
          </div>
        ) : !api ? (
          <div className="browser-empty" role="status">
            <ExternalLink size={22} />
            <span>{t('browserTab.externalFallback')}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
