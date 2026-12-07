import { afterEach, describe, expect, it, vi } from 'vitest';
import { dateKey, dailyTitle } from '../core/daily';
import { MemoryVault } from '../storage/memoryVault';
import { WorkspaceSession } from '../storage/session';
import { VaultRepository } from '../storage/vaultRepository';
import { ensureToday } from './operations';
import { getPreferences, setPreferences } from './platform/preferences';
import { setSession } from './workspace';

describe('ensureToday with invalid system locales', () => {
  const preferencesBeforeTest = getPreferences();
  let session: WorkspaceSession | null = null;

  afterEach(async () => {
    if (session) await session.close();
    session = null;
    setPreferences({ locale: preferencesBeforeTest.locale });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function openWorkspace(): Promise<WorkspaceSession> {
    const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'daily-locale-id'), {
      delayMs: 0,
    });
    if (!opened.ok) throw new Error(opened.error);
    session = opened.value;
    setSession(session);
    return session;
  }

  function useSystemLanguages(languages: string[]): void {
    vi.stubGlobal('navigator', { languages });
  }

  async function createExistingDaily(title: string, date: Date): Promise<string> {
    const workspace = session!;
    const journal = workspace.execute({
      type: 'page.create',
      id: 'journal',
      parentId: null,
      title: 'Journal',
      kind: 'journal',
      now: 1,
    });
    if (!journal.ok) throw new Error(journal.error);
    const daily = workspace.execute({
      type: 'page.create',
      id: 'daily-note',
      parentId: 'journal',
      title,
      dailyDate: dateKey(date),
      now: 2,
    });
    if (!daily.ok) throw new Error(daily.error);
    return 'daily-note';
  }

  it('recognizes and renames an automatic title from a valid tag after an invalid tag', async () => {
    const date = new Date(2026, 6, 5, 12);
    await openWorkspace();
    setPreferences({ locale: 'pt' });
    useSystemLanguages(['C', 'fr-FR']);
    const id = await createExistingDaily(dailyTitle(date, 'fr-FR'), date);

    expect(ensureToday(date)).toBe(id);
    expect(session!.getState().pages[id]?.title).toBe(dailyTitle(date, 'pt'));
  });

  it('leaves a manually named daily note unchanged', async () => {
    const date = new Date(2026, 6, 5, 12);
    await openWorkspace();
    setPreferences({ locale: 'pt' });
    useSystemLanguages(['C', 'fr-FR']);
    const id = await createExistingDaily('Planning and calls', date);

    expect(ensureToday(date)).toBe(id);
    expect(session!.getState().pages[id]?.title).toBe('Planning and calls');
  });

  it('still creates today when no daily note exists', async () => {
    const date = new Date(2026, 6, 5, 12);
    await openWorkspace();
    setPreferences({ locale: 'pt' });
    useSystemLanguages(['C', 'fr-FR']);

    const id = ensureToday(date);

    expect(id).not.toBeNull();
    expect(session!.getState().pages[id!]?.title).toBe(dailyTitle(date, 'pt'));
    expect(session!.getState().pages[id!]?.dailyDate).toBe(dateKey(date));
  });

  it('does not suppress unexpected locale validation errors', async () => {
    const date = new Date(2026, 6, 5, 12);
    await openWorkspace();
    setPreferences({ locale: 'pt' });
    useSystemLanguages(['en']);
    const id = await createExistingDaily(dailyTitle(date, 'en'), date);
    vi.spyOn(Intl, 'getCanonicalLocales').mockImplementation(() => {
      throw new Error('unexpected validation failure');
    });

    expect(() => ensureToday(date)).toThrow('unexpected validation failure');
    expect(session!.getState().pages[id]?.title).toBe(dailyTitle(date, 'en'));
  });
});
