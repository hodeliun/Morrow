import type { VaultScan } from '../../core/vault/load';
import { basename, dirname, encodePathForUrl, isPageFile } from '../../core/vault/paths';
import { validateVaultFilePath } from '../../core/vaultFiles';
import type { VaultOp, VaultOpResult } from '../../core/vault/plan';
import type { VaultBridge, VaultChange } from '../../storage/vaultBridge';
import { useEffect, useState } from 'react';
import { desktop, nativeFileUrl } from './desktop';
import type { DesktopVaultApi, VaultFilePage } from './desktop';

// the vault as the desktop shell exposes it, every call goes through the shell's path checks
export function desktopVaultBridge(api: DesktopVaultApi, root: string): VaultBridge {
  return {
    root,
    scan: async () => (await api.scan()) as VaultScan,
    apply: async (ops: VaultOp[]) => (await api.apply(ops)) as VaultOpResult[],
    readText: (path) => api.readText(path),
    readBytes: async (path) => {
      const bytes = await api.readBytes(path);
      return bytes ? (bytes.slice().buffer as ArrayBuffer) : null;
    },
    createFile: (path, data) => api.createFile(path, data),
    ...(api.replaceFile
      ? { replaceFile: (path: string, data: ArrayBuffer) => api.replaceFile!(path, data) }
      : {}),
    exists: (path) => api.exists(path),
    listFiles: (dir) => api.list(dir),
    listRegularFiles: (paths) => listRegularFilesByMetadata(api, paths),
    fileVersion: (path) => fileVersionByMetadata(api, path),
    ...(api.renameCatalogFile
      ? {
          renameCatalogFile: (path, name, generation, expected) =>
            api.renameCatalogFile!(path, name, generation, expected),
        }
      : {}),
    onChange: (listener) => api.onChanges((changes) => listener(changes as VaultChange[])),
    fileUrl: (path) => nativeFileUrl('vault', encodePathForUrl(path)),
  };
}

async function fileVersionByMetadata(
  api: DesktopVaultApi,
  path: string,
): Promise<{ size: number | null; modified: number | null; identity: string | null } | null> {
  const checked = validateVaultFilePath(path);
  const generation = api.currentGeneration?.() ?? null;
  if (!checked.ok || checked.value !== path || isPageFile(path) || generation === null) return null;
  const directory = dirname(path);
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (let count = 0; count < 1000; count++) {
    const page: VaultFilePage | null = await api.listFilesPage(directory, cursor, 200).catch(() => null);
    if (
      !page || page.generation !== generation || api.currentGeneration?.() !== generation ||
      (page.status !== 'ready' && page.status !== 'empty')
    ) return null;
    const entry = page.entries.find((candidate) => candidate.path === path && candidate.kind === 'file');
    if (entry) return { size: entry.size, modified: entry.modified, identity: entry.identity ?? null };
    if (page.nextCursor === null) return null;
    if (seenCursors.has(page.nextCursor)) return null;
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return null;
}

async function listRegularFilesByMetadata(
  api: DesktopVaultApi,
  requestedPaths: readonly string[],
): Promise<readonly string[]> {
  const generation = api.currentGeneration?.() ?? null;
  if (generation === null || !Number.isSafeInteger(generation) || generation < 0) return [];

  const groups = new Map<string, Map<string, string>>();
  for (const path of new Set(requestedPaths)) {
    const checked = validateVaultFilePath(path);
    if (!checked.ok || checked.value !== path || isPageFile(path)) continue;
    const directory = dirname(path);
    const names = groups.get(directory) ?? new Map<string, string>();
    names.set(basename(path), path);
    groups.set(directory, names);
  }

  const regular = new Set<string>();
  for (const [directory, names] of groups) {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    const resolvedInDirectory = new Set<string>();
    for (let pageCount = 0; pageCount < 1000; pageCount++) {
      const page: VaultFilePage | null = await api.listFilesPage(directory, cursor, 500).catch(() => null);
      if (
        !page || page.generation !== generation || api.currentGeneration?.() !== generation ||
        (page.status !== 'ready' && page.status !== 'empty')
      ) return [];
      for (const entry of page.entries) {
        const expected = names.get(entry.name);
        if (!expected || entry.path !== expected) continue;
        resolvedInDirectory.add(expected);
        if (entry.kind === 'file') {
          regular.add(expected);
        }
      }
      if (resolvedInDirectory.size >= names.size || page.nextCursor === null) break;
      if (seenCursors.has(page.nextCursor)) return [];
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
      if (pageCount === 999) return [];
    }
  }
  return api.currentGeneration?.() === generation ? [...regular] : [];
}

export function vaultName(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).pop() ?? root;
}

// sent when the open vault is given a new name, so the sidebar shows it straight away
export const VAULT_RENAMED = 'morrow:vault-renamed';

// the name a vault shows: the one it was given, kept in the vault, or else its folder's name
export function useVaultName(root: string | null): string {
  const [named, setNamed] = useState<string | null>(null);
  useEffect(() => {
    if (!root) return;
    let live = true;
    const load = () =>
      void desktop?.vault
        ?.state()
        .then((vaults) => live && setNamed(vaults.recent.find((item) => item.path === root)?.name ?? null))
        .catch(() => undefined);
    load();
    window.addEventListener(VAULT_RENAMED, load);
    return () => {
      live = false;
      window.removeEventListener(VAULT_RENAMED, load);
    };
  }, [root]);
  return named ?? (root ? vaultName(root) : '');
}
