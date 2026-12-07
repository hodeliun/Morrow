import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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
    const native = readFileSync(resolve(process.cwd(), 'src-tauri/src/browser_tabs.rs'), 'utf8');
    expect(native).not.toContain('.initialization_script(');
    expect(native).toContain('NewWindowResponse::Deny');
    expect(native).toContain('PermissionResponse::Deny');
    expect(native).toContain('.on_download(|_, _| false)');
    expect(native).toContain('.data_directory(directory)');
    expect(native).toContain('.data_store_identifier(MAC_WEB_PROFILE_ID)');
    expect(native).toContain('.incognito(true)');
  });
});
