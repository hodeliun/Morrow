import type {
  VaultFileAction,
  VaultFileActionResult,
  VaultFilePage,
  VaultImageReadResult,
  VaultImageReadStatus,
  VaultPdfReadResult,
  VaultPdfReadStatus,
} from './desktop';
import { internalViewerForExtension } from './fileOpening';
import { validateVaultCatalogImagePath, validateVaultCatalogPdfPath } from '../../core/vaultFiles';

export interface VaultFilePageRequest {
  directory: string;
  generation: number;
  cursor: string | null;
  limit: number;
}

export interface VaultFileActionRequest {
  path: string;
  generation: number;
  action: VaultFileAction;
  applicationId?: string;
}

export interface VaultSessionTransition {
  generation?: unknown;
  sessionGeneration?: unknown;
}

export interface VaultImageReadRequest {
  path: string;
  generation: number;
}

export interface VaultPdfReadRequest {
  path: string;
  generation: number;
}

export function usesLegacyMobileSystemOpen(
  platform: string,
  action: VaultFileAction,
  applicationId?: string,
): boolean {
  return platform === 'android' && action === 'open' && !applicationId;
}

type InvokeVaultFilePage = (request: VaultFilePageRequest) => Promise<VaultFilePage>;
type InvokeVaultFileAction = (request: VaultFileActionRequest) => Promise<VaultFileActionResult>;
type InvokeVaultImageRead = (
  request: VaultImageReadRequest,
) => Promise<{ status: VaultImageReadStatus; data: Uint8Array | null }>;
type InvokeVaultPdfRead = (
  request: VaultPdfReadRequest,
) => Promise<{ status: VaultPdfReadStatus; data: Uint8Array | null }>;

const stalePage = (generation: number): VaultFilePage => ({
  generation,
  status: 'stale',
  entries: [],
  nextCursor: null,
  error: null,
});

const isSafeGeneration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// A page may finish after another vault has opened. Keep the native generation and local transition
// epoch together so A→B→A cannot make a delayed result from the first A look current again.
export function createVaultFilePageSession(
  invokePage: InvokeVaultFilePage,
  invokeAction?: InvokeVaultFileAction,
  invokeImageRead?: InvokeVaultImageRead,
  invokePdfRead?: InvokeVaultPdfRead,
) {
  let epoch = 0;
  let generationFloor = 0;
  let generation: number | null = null;
  const generationListeners = new Set<() => void>();

  function notifyGenerationChange(previous: number | null): void {
    if (generation === previous) return;
    for (const listener of [...generationListeners]) listener();
  }

  function beginTransition(): number {
    epoch += 1;
    const previous = generation;
    generation = null;
    notifyGenerationChange(previous);
    return epoch;
  }

  function acceptTransition(transitionEpoch: number, result: VaultSessionTransition): void {
    const previous = generation;
    if (isSafeGeneration(result.generation) && result.generation > generationFloor) {
      generationFloor = result.generation;
      if (generation !== null && generation < result.generation) generation = null;
    }
    if (transitionEpoch !== epoch) {
      notifyGenerationChange(previous);
      return;
    }
    if (result.sessionGeneration === null) {
      generation = null;
      notifyGenerationChange(previous);
      return;
    }
    if (!isSafeGeneration(result.sessionGeneration) || result.sessionGeneration < generationFloor) {
      generation = null;
      notifyGenerationChange(previous);
      return;
    }
    generationFloor = Math.max(generationFloor, result.sessionGeneration);
    generation = result.sessionGeneration;
    notifyGenerationChange(previous);
  }

  async function listFilesPage(
    directory: string,
    cursor: string | null = null,
    limit = 100,
  ): Promise<VaultFilePage> {
    const requestEpoch = epoch;
    const requestGeneration = generation;
    if (requestGeneration === null) return stalePage(generationFloor);

    const result = await invokePage({ directory, generation: requestGeneration, cursor, limit });
    if (
      epoch !== requestEpoch ||
      generation !== requestGeneration ||
      result.generation !== requestGeneration
    ) {
      return stalePage(generation ?? Math.max(generationFloor, result.generation));
    }
    return result;
  }

  async function actOnFile(
    path: string,
    requestedGeneration: number,
    action: VaultFileAction,
    applicationId?: string,
  ): Promise<VaultFileActionResult> {
    const requestEpoch = epoch;
    const requestGeneration = generation;
    if (
      requestGeneration === null ||
      requestedGeneration !== requestGeneration ||
      !isSafeGeneration(requestedGeneration)
    ) {
      return { generation: requestGeneration ?? generationFloor, status: 'stale' };
    }
    if (!invokeAction) return { generation: requestGeneration, status: 'unavailable' };

    let result: VaultFileActionResult;
    try {
      result = await invokeAction({
        path,
        generation: requestGeneration,
        action,
        ...(applicationId ? { applicationId } : {}),
      });
    } catch {
      if (epoch !== requestEpoch || generation !== requestGeneration) {
        return { generation: generation ?? generationFloor, status: 'stale' };
      }
      return { generation: requestGeneration, status: 'failed' };
    }

    if (
      epoch !== requestEpoch ||
      generation !== requestGeneration ||
      !isSafeGeneration(result.generation) ||
      result.generation !== requestGeneration
    ) {
      return { generation: generation ?? Math.max(generationFloor, result.generation), status: 'stale' };
    }
    return result;
  }

  async function openFile(path: string, applicationId?: string): Promise<VaultFileActionResult> {
    return openFileAtGeneration(path, generation, applicationId);
  }

  async function openFileAtGeneration(
    path: string,
    requestedGeneration: number | null,
    applicationId?: string,
  ): Promise<VaultFileActionResult> {
    const requestGeneration = requestedGeneration;
    if (requestGeneration === null) return { generation: generationFloor, status: 'stale' };
    return actOnFile(path, requestGeneration, 'open', applicationId);
  }

  async function readImageAtGeneration(
    path: string,
    requestedGeneration: number,
  ): Promise<VaultImageReadResult> {
    const requestEpoch = epoch;
    const requestGeneration = generation;
    if (
      requestGeneration === null ||
      requestedGeneration !== requestGeneration ||
      !isSafeGeneration(requestedGeneration)
    ) {
      return { generation: requestGeneration ?? generationFloor, status: 'stale', data: null };
    }
    if (!validateVaultCatalogImagePath(path).ok || internalViewerForExtension(path) !== 'image') {
      return { generation: requestGeneration, status: 'invalidResource', data: null };
    }
    if (!invokeImageRead) {
      return { generation: requestGeneration, status: 'unavailable', data: null };
    }

    let result: Awaited<ReturnType<InvokeVaultImageRead>>;
    try {
      result = await invokeImageRead({ path, generation: requestGeneration });
    } catch {
      if (epoch !== requestEpoch || generation !== requestGeneration) {
        return { generation: generation ?? generationFloor, status: 'stale', data: null };
      }
      return { generation: requestGeneration, status: 'failed', data: null };
    }

    if (epoch !== requestEpoch || generation !== requestGeneration) {
      return { generation: generation ?? generationFloor, status: 'stale', data: null };
    }
    return {
      generation: requestGeneration,
      status: result.status,
      data: result.status === 'ready' ? result.data : null,
    };
  }

  async function readPdfAtGeneration(path: string, requestedGeneration: number): Promise<VaultPdfReadResult> {
    const requestEpoch = epoch;
    const requestGeneration = generation;
    if (
      requestGeneration === null ||
      requestedGeneration !== requestGeneration ||
      !isSafeGeneration(requestedGeneration)
    ) {
      return { generation: requestGeneration ?? generationFloor, status: 'stale', data: null };
    }
    if (!validateVaultCatalogPdfPath(path).ok || internalViewerForExtension(path) !== 'pdf') {
      return { generation: requestGeneration, status: 'invalidResource', data: null };
    }
    if (!invokePdfRead) {
      return { generation: requestGeneration, status: 'unavailable', data: null };
    }

    let result: Awaited<ReturnType<InvokeVaultPdfRead>>;
    try {
      result = await invokePdfRead({ path, generation: requestGeneration });
    } catch {
      if (epoch !== requestEpoch || generation !== requestGeneration) {
        return { generation: generation ?? generationFloor, status: 'stale', data: null };
      }
      return { generation: requestGeneration, status: 'failed', data: null };
    }

    if (epoch !== requestEpoch || generation !== requestGeneration) {
      return { generation: generation ?? generationFloor, status: 'stale', data: null };
    }
    return {
      generation: requestGeneration,
      status: result.status,
      data: result.status === 'ready' ? result.data : null,
    };
  }

  return {
    beginTransition,
    acceptTransition,
    listFilesPage,
    actOnFile,
    openFile,
    openFileAtGeneration,
    readImageAtGeneration,
    readPdfAtGeneration,
    currentGeneration: () => generation,
    subscribeGeneration(listener: () => void) {
      generationListeners.add(listener);
      return () => generationListeners.delete(listener);
    },
  };
}
