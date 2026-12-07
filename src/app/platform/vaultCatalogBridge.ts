import type { VaultFilePage } from './desktop';

export interface VaultFilePageRequest {
  directory: string;
  generation: number;
  cursor: string | null;
  limit: number;
}

export interface VaultSessionTransition {
  generation?: unknown;
  sessionGeneration?: unknown;
}

type InvokeVaultFilePage = (request: VaultFilePageRequest) => Promise<VaultFilePage>;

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
export function createVaultFilePageSession(invokePage: InvokeVaultFilePage) {
  let epoch = 0;
  let generationFloor = 0;
  let generation: number | null = null;

  function beginTransition(): number {
    epoch += 1;
    generation = null;
    return epoch;
  }

  function acceptTransition(transitionEpoch: number, result: VaultSessionTransition): void {
    if (isSafeGeneration(result.generation) && result.generation > generationFloor) {
      generationFloor = result.generation;
      if (generation !== null && generation < result.generation) generation = null;
    }
    if (transitionEpoch !== epoch) return;
    if (result.sessionGeneration === null) {
      generation = null;
      return;
    }
    if (!isSafeGeneration(result.sessionGeneration) || result.sessionGeneration < generationFloor) {
      generation = null;
      return;
    }
    generationFloor = Math.max(generationFloor, result.sessionGeneration);
    generation = result.sessionGeneration;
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

  return { beginTransition, acceptTransition, listFilesPage };
}
