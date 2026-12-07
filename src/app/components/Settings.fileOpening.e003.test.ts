// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsDialog } from './Settings';
import { t } from '../i18n';
import { getPreferences, setPreferences } from '../platform/preferences';

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  setPreferences({ fileOpenPreferences: {} });
});

describe('profile file opening settings', () => {
  it('shows when a previously selected application is no longer available on this device', async () => {
    setPreferences({
      fileOpenPreferences: {
        docx: { mode: 'application', applicationId: 'OpenWith.Writer' },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(SettingsDialog, { section: 'general' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain(t('settings.general.fileOpening.unavailableApplication'));
    expect(getPreferences().fileOpenPreferences.docx).toEqual({
      mode: 'application',
      applicationId: 'OpenWith.Writer',
    });
  });
});
