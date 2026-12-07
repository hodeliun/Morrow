// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { E003_FUTURE_MARKER, E003_FUTURE_MARKER_PATH } from '../../storage/fixtures/e003-fork-compatibility';
import { setSession } from '../workspace';
import { outlined, PageView } from './PageView';

let seq = 0;
const newId = () => `ui-id-${++seq}`;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('PageView protected read-only fallback', () => {
  it('keeps a heading in the seventh editor column visible to the page outline', () => {
    const prose = document.createElement('div');
    const wrapper = document.createElement('div');
    wrapper.className = 'columns-editor';
    const grid = document.createElement('div');
    grid.className = 'columns';
    grid.setAttribute('data-columns', '');
    wrapper.append(grid);
    let seventhHeading: HTMLHeadingElement | null = null;
    for (let index = 0; index < 7; index++) {
      const column = document.createElement('div');
      column.className = 'column';
      column.setAttribute('data-column', '');
      if (index === 6) {
        seventhHeading = document.createElement('h2');
        seventhHeading.textContent = 'Seventh column heading';
        Object.defineProperty(seventhHeading, 'getClientRects', { value: () => [{}] });
        column.append(seventhHeading);
      }
      grid.append(column);
    }
    prose.append(wrapper);

    expect(wrapper.hasAttribute('data-columns')).toBe(false);
    expect(grid.hasAttribute('data-columns')).toBe(true);
    expect(seventhHeading).not.toBeNull();
    expect(outlined(seventhHeading!, prose)).toBe(true);
  });

  it('renders protected reason banner and raw read-only source without an active editor', async () => {
    const vault = new MemoryVault({
      [E003_FUTURE_MARKER_PATH]: E003_FUTURE_MARKER,
      '.morrow/workspace.json': JSON.stringify({
        version: 1,
        pages: { [E003_FUTURE_MARKER_PATH]: { id: 'prot-1', created: 1, order: 0 } },
      }),
      '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
      void session.close();
    });

    await act(async () => {
      root.render(createElement(PageView, { id: 'prot-1', find: null, anchor: null }));
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/Morrow block marker/i);
    const raw = container.querySelector('pre.readonly-text');
    expect(raw?.textContent).toContain('<!-- morrow:future-block:v9:opaque -->');
    expect(container.querySelector('.ProseMirror')).toBeNull();
    const titleInput = container.querySelector<HTMLTextAreaElement>('textarea.page-title');
    expect(titleInput?.readOnly).toBe(true);
    expect(vault.text(E003_FUTURE_MARKER_PATH)).toBe(E003_FUTURE_MARKER);
  });
});
