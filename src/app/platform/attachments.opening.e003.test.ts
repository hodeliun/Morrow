// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { Dialogs } from '../components/Dialogs';
import { closeDialog, getUi } from '../ui';
import { fileUrl, openVaultFile, registerVaultFileOpener } from './attachments';
import { setPreferences } from './preferences';
import { setSession } from '../workspace';

const pdfMount = vi.hoisted(() => ({ mountPdf: vi.fn() }));
vi.mock('../editor/PdfView', () => ({ mountPdf: pdfMount.mountPdf }));

let sequence = 0;
const sessions: WorkspaceSession[] = [];
const roots: Array<{ root: ReturnType<typeof createRoot>; container: HTMLElement }> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function makeSession(contents: string, path = 'Media/Manual.txt'): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(
    new VaultRepository(new MemoryVault({ [path]: contents }), () => `open-test-${++sequence}`),
    { delayMs: 0 },
  );
  if (!opened.ok) throw new Error(opened.error);
  sessions.push(opened.value);
  return opened.value;
}

function mountDialogs() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ root, container });
  act(() => root.render(createElement(Dialogs)));
  return container;
}

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  closeDialog();
  registerVaultFileOpener(null);
  pdfMount.mountPdf.mockReset();
  setPreferences({ fileOpenPreferences: {} });
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  vi.restoreAllMocks();
});

describe('vault attachment opening stays bound to the click session', () => {
  it('keeps the extension preference chosen at click while the same path is loading', async () => {
    const session = await makeSession('first vault contents');
    setSession(session);
    setPreferences({ fileOpenPreferences: { txt: { mode: 'internal' } } });
    const hasFile = deferred<boolean>();
    vi.spyOn(session, 'hasVaultFile').mockReturnValueOnce(hasFile.promise);
    const seen = vi.fn(async (_path: string, _url: string | null, preference?: { mode: string }) => {
      return preference?.mode === 'internal';
    });
    const unregister = registerVaultFileOpener(seen as never);

    const opening = openVaultFile('Media/Manual.txt', session);
    setPreferences({ fileOpenPreferences: { txt: { mode: 'application', applicationId: 'OpenWith.Writer' } } });
    hasFile.resolve(true);

    await expect(opening).resolves.toBe(true);
    expect(seen).toHaveBeenCalledWith('Media/Manual.txt', 'memory://Media/Manual.txt', { mode: 'internal' });
    unregister();
  });

  it('does not open delayed content after switching to another vault with the same path', async () => {
    const first = await makeSession('first vault contents');
    const second = await makeSession('second vault contents');
    setSession(first);
    setPreferences({ fileOpenPreferences: { txt: { mode: 'internal' } } });
    const read = deferred<Awaited<ReturnType<WorkspaceSession['getFile']>>>();
    const readFile = vi.spyOn(first, 'getFile').mockReturnValueOnce(read.promise);
    mountDialogs();

    const opening = openVaultFile('Media/Manual.txt', first);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith('Media/Manual.txt');

    setSession(second);
    setPreferences({ fileOpenPreferences: { txt: { mode: 'application', applicationId: 'OpenWith.Writer' } } });
    read.resolve(await second.getFile('Media/Manual.txt'));

    await expect(opening).resolves.toBe(false);
    expect(getUi().dialog).toBeNull();
    expect(document.body.querySelector('.file-preview-text')).toBeNull();
  });

  it('closes an already-open preview when the workspace changes, even if the path exists again', async () => {
    const first = await makeSession('first vault contents');
    const second = await makeSession('second vault contents');
    setSession(first);
    setPreferences({ fileOpenPreferences: { txt: { mode: 'internal' } } });
    mountDialogs();

    await act(async () => {
      await openVaultFile('Media/Manual.txt', first);
      await Promise.resolve();
    });
    expect(document.body.querySelector('.file-preview-text')?.textContent).toBe('first vault contents');

    await act(async () => {
      setSession(second);
      await Promise.resolve();
    });
    expect(getUi().dialog).toBeNull();
    expect(document.body.querySelector('.file-preview-text')).toBeNull();
    expect(document.body.textContent).not.toContain('second vault contents');
  });

  it('passes the captured workspace and generation guard to the PDF renderer', async () => {
    const first = await makeSession('first vault PDF bytes', 'Media/Manual.pdf');
    const second = await makeSession('second vault PDF bytes', 'Media/Manual.pdf');
    setSession(first);
    setPreferences({ fileOpenPreferences: { pdf: { mode: 'internal' } } });
    mountDialogs();
    const destroy = vi.fn(async () => {});
    pdfMount.mountPdf.mockResolvedValue({ destroy });

    let opened = false;
    await act(async () => {
      opened = await openVaultFile('Media/Manual.pdf', first);
    });
    expect(opened).toBe(true);
    expect(getUi().dialog).toMatchObject({ kind: 'filePreview', viewer: 'pdf' });
    const pdfModule = await import('../editor/PdfView');
    expect(pdfModule.mountPdf).toBe(pdfMount.mountPdf);
    for (let i = 0; i < 8 && pdfMount.mountPdf.mock.calls.length === 0; i++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    expect(pdfMount.mountPdf).toHaveBeenCalledOnce();
    const [, , , capturedSession, canUseSession] = pdfMount.mountPdf.mock.calls[0] as [
      HTMLElement,
      string,
      boolean,
      WorkspaceSession,
      () => boolean,
    ];
    expect(capturedSession).toBe(first);
    expect(canUseSession()).toBe(true);

    await act(async () => {
      setSession(second);
      await Promise.resolve();
    });
    expect(canUseSession()).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('does not reuse a cached object URL between vault sessions with the same file path', async () => {
    class BrowserMemoryVault extends MemoryVault {
      override fileUrl(_path: string): string {
        return '';
      }
    }
    const makeBrowserSession = async (contents: string) => {
      const opened = await WorkspaceSession.open(
        new VaultRepository(new BrowserMemoryVault({ 'Media/Manual.txt': contents }), () => `url-test-${++sequence}`),
        { delayMs: 0 },
      );
      if (!opened.ok) throw new Error(opened.error);
      sessions.push(opened.value);
      return opened.value;
    };
    const first = await makeBrowserSession('first bytes');
    const second = await makeBrowserSession('second bytes');
    const objectUrl = vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => 'blob:first')
      .mockImplementationOnce(() => 'blob:second');

    await expect(fileUrl('Media/Manual.txt', first)).resolves.toBe('blob:first');
    await expect(fileUrl('Media/Manual.txt', second)).resolves.toBe('blob:second');
    expect(objectUrl).toHaveBeenCalledTimes(2);
  });
});
