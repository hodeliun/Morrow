import { commitEditors } from './editor/commits';
import { COPY_LEGACY_KEY } from './legacy';
import { desktop } from './platform/desktop';
import { t } from './i18n';
import { toast } from './ui';
import { getSession } from './workspace';
import { browserTabLifecycle } from './browserTabLifecycle';
import { clearBrowserTabStates, suspendBrowserTabStates } from './browserTabState';
import type { DesktopVaultApi } from './platform/desktop';

async function restoreSourceAfterFailedSelect(
  vault: DesktopVaultApi,
  source: string | null,
  generation: number | null,
): Promise<boolean> {
  try {
    const current = await vault.state();
    const currentGeneration = vault.currentGeneration?.() ?? null;
    if (generation !== null && currentGeneration !== null && currentGeneration !== generation) return false;
    if (current.current === source) return true;
    if (!source) return false;

    const rollback = await vault.select(source);
    if (!rollback.ok) return false;
    const restored = await vault.state();
    const restoredGeneration = vault.currentGeneration?.() ?? null;
    return restored.current === source &&
      (generation === null || restoredGeneration === null || restoredGeneration === generation);
  } catch {
    return false;
  }
}

async function failClosedAfterUncertainSelect(vault: DesktopVaultApi): Promise<void> {
  try {
    await vault.close();
  } catch {
    // Reload below drops the old JavaScript workspace even if native close reports an error.
  }
  clearBrowserTabStates();
  toast(t('browserTab.vaultSwitchStateUncertain'), { tone: 'error' });
  window.location.reload();
}

// opens another folder: pending edits are saved, then the window starts over with the new vault
export async function switchVault(dir: string, options: { copyLegacy?: boolean } = {}): Promise<boolean> {
  const vault = desktop?.vault;
  if (!vault) return false;
  let session: ReturnType<typeof getSession> | null = null;
  let releaseMutationFence: (() => void) | null = null;
  let releaseBrowserTabFence: (() => void) | null = null;
  let hadDefaultRelationPending = false;
  let previousLocation: string | null = null;
  let previousGeneration: number | null = null;
  let keepBrowserTabFence = false;
  try {
    try {
      session = getSession();
      previousLocation = session.location;
      previousGeneration = vault.currentGeneration?.() ?? null;
      hadDefaultRelationPending = session.pendingDefaultRowCreationIds.length > 0;
      if (session.isMutationFenced) {
        toast('A workspace operation is still in progress. Try switching vaults again when it finishes.', {
          tone: 'error',
        });
        return false;
      }
      commitEditors();
      hadDefaultRelationPending ||= session.pendingDefaultRowCreationIds.length > 0;
      releaseMutationFence = session.acquireMutationFence();
      const saved = await session.flush();
      const defaultRelationPendingNow = session.pendingDefaultRowCreationIds.length > 0;
      if (
        (hadDefaultRelationPending || defaultRelationPendingNow) &&
        (!saved || defaultRelationPendingNow)
      ) {
        toast(
          session.saveStatus.error ??
            'A relation-default row is still waiting for a durable save. Retry it before switching vaults.',
          { tone: 'error' },
        );
        return false;
      }
    } catch {
      if (hadDefaultRelationPending && session) {
        toast(
          session.saveStatus.error ??
            'A relation-default row is still waiting for a durable save. Retry it before switching vaults.',
          { tone: 'error' },
        );
        return false;
      }
      // no workspace is open yet when choosing the first vault, or an unrelated legacy save failed
    }

    const browserTabs = desktop?.browserTabs;
    if (browserTabs) {
      try {
        releaseBrowserTabFence = browserTabLifecycle.acquireVaultSwitchFence();
        suspendBrowserTabStates();
        await browserTabLifecycle.suspendAll(browserTabs);
        await browserTabLifecycle.closeAll(browserTabs);
      } catch {
        toast(t('browserTab.closeBeforeVaultSwitchFailed'), { tone: 'error' });
        return false;
      }
    }

    let result: Awaited<ReturnType<DesktopVaultApi['select']>>;
    try {
      result = await vault.select(dir);
    } catch {
      if (!(await restoreSourceAfterFailedSelect(vault, previousLocation, previousGeneration))) {
        keepBrowserTabFence = Boolean(releaseBrowserTabFence);
        await failClosedAfterUncertainSelect(vault);
      } else {
        toast(t('toasts.folderCouldNotOpen'), { tone: 'error' });
      }
      return false;
    }
    if (!result.ok) {
      if (!(await restoreSourceAfterFailedSelect(vault, previousLocation, previousGeneration))) {
        keepBrowserTabFence = Boolean(releaseBrowserTabFence);
        await failClosedAfterUncertainSelect(vault);
      } else {
        toast(result.error ?? t('toasts.folderCouldNotOpen'), { tone: 'error' });
      }
      return false;
    }
    clearBrowserTabStates();
    if (options.copyLegacy) sessionStorage.setItem(COPY_LEGACY_KEY, '1');
    keepBrowserTabFence = Boolean(releaseBrowserTabFence);
    window.location.reload();
    return true;
  } finally {
    releaseMutationFence?.();
    if (!keepBrowserTabFence) releaseBrowserTabFence?.();
  }
}

// asks for a folder. a phone first asks to be allowed to read files outside the app, and says so when it is not
export async function chooseFolder(): Promise<string | null> {
  try {
    return (await desktop?.vault?.choose()) ?? null;
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), { tone: 'error', durationMs: 8000 });
    return null;
  }
}

export async function chooseVaultFolder(options: { copyLegacy?: boolean } = {}): Promise<void> {
  const dir = await chooseFolder();
  if (dir) await switchVault(dir, options);
}

export async function createVault(options: { copyLegacy?: boolean } = {}): Promise<void> {
  const vault = desktop?.vault;
  if (!vault) return;
  try {
    await switchVault(await vault.createDefault(), options);
  } catch (error) {
    toast(
      t('toasts.folderCouldNotCreate', { error: error instanceof Error ? error.message : String(error) }),
      {
        tone: 'error',
      },
    );
  }
}
