import { describe, expect, it } from 'vitest';
import {
  fileOpenPreferenceFor,
  internalViewerForExtension,
  normalizeFileOpenPreferences,
  normalizeFileExtension,
} from './fileOpening';

describe('file opening preferences', () => {
  it('normalizes extension keys and picks a system default when there is no override', () => {
    expect(normalizeFileExtension(' Reports/Manual.DOCX ')).toBe('docx');
    expect(normalizeFileExtension('Reports/README')).toBe('');
    expect(normalizeFileExtension('.docx')).toBe('docx');
    expect(normalizeFileExtension('folder/.profile')).toBe('');
    expect(fileOpenPreferenceFor('Reports/Manual.DOCX', {})).toEqual({ mode: 'system' });
  });

  it('keeps only safe, device-local mode records and app identifiers', () => {
    expect(
      normalizeFileOpenPreferences({
        '.DOCX': { mode: 'application', applicationId: 'C:\\Apps\\Writer.exe' },
        psd: { mode: 'application', applicationId: 'OpenWith.GraphicsEditor' },
        pdf: { mode: 'internal', applicationId: 'ignored' },
        exe: { mode: 'application', applicationId: 'x'.repeat(5000) },
        'C:\\outside.exe': { mode: 'application', applicationId: 'C:\\Apps\\Writer.exe' },
        bad: { mode: 'shell', applicationId: 'cmd.exe' },
        empty: null,
      }),
    ).toEqual({
      docx: { mode: 'application', applicationId: 'C:\\Apps\\Writer.exe' },
      exe: { mode: 'application' },
      pdf: { mode: 'internal' },
      psd: { mode: 'application', applicationId: 'OpenWith.GraphicsEditor' },
    });
  });

  it('offers only Morrow viewers that already have an internal renderer', () => {
    expect(internalViewerForExtension('PNG')).toBe('image');
    expect(internalViewerForExtension('manual.pdf')).toBe('pdf');
    expect(internalViewerForExtension('recording.MP4')).toBe('video');
    expect(internalViewerForExtension('recording.ogv')).toBe('video');
    expect(internalViewerForExtension('voice.weba')).toBe('audio');
    expect(internalViewerForExtension('manual.docx')).toBeNull();
    expect(internalViewerForExtension('page.html')).toBeNull();
  });
});
