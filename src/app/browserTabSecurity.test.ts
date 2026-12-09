import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from './i18n/locales/en';
import { es } from './i18n/locales/es';
import { pt } from './i18n/locales/pt';

describe('isolated browser tab native boundary', () => {
  it('limits app capabilities to the two privileged Morrow webviews', () => {
    const capability = JSON.parse(
      readFileSync(resolve(process.cwd(), 'src-tauri/capabilities/default.json'), 'utf8'),
    ) as { webviews?: string[]; windows?: string[]; remote?: unknown };
    expect(capability.webviews).toEqual(['main', 'capture']);
    expect(capability.windows).toBeUndefined();
    expect(capability.remote).toBeUndefined();
  });

  it('builds remote children without a Morrow initialization script or browser grants', () => {
    const native = readFileSync(resolve(process.cwd(), 'src-tauri/src/browser_tabs.rs'), 'utf8').replace(/\r\n/g, '\n');
    expect(native).not.toContain('.initialization_script(');
    expect(native).toContain('NewWindowResponse::Deny');
    expect(native).toContain('PermissionResponse::Deny');
    expect(native).toContain('.on_download(move |_, _| {');
    expect(native).toContain('emit_download_restriction(&download_app, &download_id)');
    expect(native).toContain('BrowserTabRestriction::DownloadBlockedSession');
    expect(native).toContain('const BROWSER_SESSION_SCOPE_ID');
    expect(native).toContain('                false\n            })');
    expect(native).toContain('.data_directory(directory)');
    expect(native).toContain('.data_store_identifier(MAC_WEB_PROFILE_ID)');
    expect(native).toContain('.incognito(true)');
    expect(native).toMatch(/child\s*\.clear_all_browsing_data\(\)/);
    expect(native).toContain('pub fn browser_tab_clear_data');
    expect(native).toContain('emit_restriction(');
  });

  it('uses the system-selected app for external links and reports launch failures', () => {
    const native = readFileSync(resolve(process.cwd(), 'src-tauri/src/lib.rs'), 'utf8');
    expect(native).toContain('.open_url(url, None::<&str>)');
    expect(native).toContain('Could not open the link in the system browser');
  });

  it('describes per-profile clearing, session downloads, and forwarded permission requests', () => {
    expect(en.browserTab.clearDataScope.toLowerCase()).toContain('macos 11–13');
    expect(en.browserTab.clearDataScope.toLowerCase()).toContain('per tab');
    expect(pt.browserTab.clearDataScope.toLowerCase()).toContain('macos 11–13');
    expect(pt.browserTab.clearDataScope.toLowerCase()).toContain('por aba');
    expect(es.browserTab.clearDataScope.toLowerCase()).toContain('macos 11–13');
    expect(es.browserTab.clearDataScope.toLowerCase()).toContain('por pestaña');
    expect(en.browserTab.clearDataScope).toContain('Other internal tabs are affected only on platforms that share that profile');
    expect(pt.browserTab.clearDataScope).toContain('Outras abas internas só são afetadas nas plataformas que compartilham esse perfil');
    expect(es.browserTab.clearDataScope).toContain('Otras pestañas internas solo se ven afectadas en las plataformas que comparten ese perfil');
    expect(en.browserTab.downloadBlockedSession).toContain('internal browser session');
    expect(pt.browserTab.downloadBlockedSession).toContain('navegador interno');
    expect(es.browserTab.downloadBlockedSession).toContain('navegador interno');
    expect(en.browserTab.permissionDenied).toContain('forwarded by the web engine');
    expect(pt.browserTab.permissionDenied).toContain('encaminhada pelo motor da Web');
    expect(es.browserTab.permissionDenied).toContain('reenviada por el motor web');
    expect(en.browserTab.externalSent).toContain('sent the link');
    expect(pt.browserTab.externalSent).toContain('encaminhou o link');
    expect(es.browserTab.externalSent).toContain('envió el enlace');
  });
});
