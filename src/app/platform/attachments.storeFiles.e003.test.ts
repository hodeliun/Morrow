import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { getSession, getWorkspaceSessionGeneration, isCurrentWorkspaceSession, setSession } from '../workspace';
import { storeFiles } from './attachments';

let nextId = 0;
const newId = () => `stale-image-store-${++nextId}`;
const sessions: WorkspaceSession[] = [];
let originalSession: WorkspaceSession | null = null;
try {
  originalSession = getSession();
} catch {
  originalSession = null;
}

async function openVault(title: string): Promise<{ session: WorkspaceSession; vault: MemoryVault; pageId: string }> {
  const vault = new MemoryVault({ [`${title}.md`]: `# ${title}\n` });
  const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  sessions.push(opened.value);
  const page = Object.values(opened.value.getState().pages).find((candidate) => candidate.title === title);
  if (!page) throw new Error(`Missing test page ${title}`);
  return { session: opened.value, vault, pageId: page.id };
}

function suspendedFile(name: string): { file: File; finish: (data: ArrayBuffer) => void } {
  const file = new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
  let finish!: (data: ArrayBuffer) => void;
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: () => new Promise<ArrayBuffer>((resolve) => (finish = resolve)),
  });
  return { file, finish: (data) => finish(data) };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) if (!session.isClosed) await session.close();
  if (originalSession && !originalSession.isClosed) setSession(originalSession);
});

describe('storeFiles workspace target', () => {
  it('does not persist a delayed image after the active vault changes', async () => {
    const first = await openVault('First image vault');
    const second = await openVault('Second image vault');
    setSession(first.session);
    const generation = getWorkspaceSessionGeneration();
    const deferred = suspendedFile('stale.png');
    const pending = storeFiles([deferred.file], first.pageId, {
      session: first.session,
      isCurrent: () => isCurrentWorkspaceSession(first.session, generation),
    });

    await Promise.resolve();
    setSession(second.session);
    deferred.finish(new Uint8Array([4, 5, 6]).buffer);

    expect(await pending).toEqual([]);
    expect((await first.session.listVaultFiles()).some((file) => file.name === 'stale.png')).toBe(false);
    expect((await second.session.listVaultFiles()).some((file) => file.name === 'stale.png')).toBe(false);
    expect(await first.vault.readBytes('attachments/stale.png')).toBeNull();
    expect(await second.vault.readBytes('attachments/stale.png')).toBeNull();
  });

  it('stores the bytes only in the session captured before reading', async () => {
    const first = await openVault('Captured target');
    const second = await openVault('Other target');
    setSession(first.session);
    const generation = getWorkspaceSessionGeneration();
    const deferred = suspendedFile('captured.png');
    const pending = storeFiles([deferred.file], first.pageId, {
      session: first.session,
      isCurrent: () => isCurrentWorkspaceSession(first.session, generation),
    });

    deferred.finish(new Uint8Array([7, 8, 9]).buffer);
    const [saved] = await pending;
    expect(saved).toBeDefined();
    expect(Array.from(new Uint8Array((await first.vault.readBytes(saved!.id))!))).toEqual([7, 8, 9]);
    expect((await second.session.listVaultFiles()).some((file) => file.name === 'captured.png')).toBe(false);
  });
});
