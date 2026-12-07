import { describe, expect, it } from 'vitest';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let idCounter = 0;
const newId = () => `image-marker-${++idCounter}`;

function pageIdByTitle(session: WorkspaceSession, title: string): string {
  const page = Object.values(session.getState().pages).find((candidate) => candidate.title === title);
  if (!page) throw new Error(`Page ${title} was not loaded`);
  return page.id;
}

describe('legacy image marker compatibility', () => {
  it('edits and reopens a representable image marker beside a local synthetic asset', async () => {
    const imagePath = 'attachments/synthetic-picture.png';
    const source =
      `<!-- morrow:image caption='Mark align="right"' align='left' width='50%' -->\n` +
      `![Synthetic accessible description|320](${imagePath})\n\n` +
      'Neighbor before\n';
    const originalImageBytes = 'Synthetic original image bytes';
    const vault = new MemoryVault({
      'Image note.md': source,
      [imagePath]: originalImageBytes,
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;

    try {
      const pageId = pageIdByTitle(session, 'Image note');
      expect(session.protectedReasons.has(pageId)).toBe(false);
      const originalBytes = new Uint8Array((await vault.readBytes(imagePath))!);
      const doc = session.getState().docs[pageId]!;
      const edited = {
        ...doc,
        content: (doc.content ?? []).map((node) =>
          node.type === 'image'
            ? {
                ...node,
                attrs: {
                  ...node.attrs,
                  caption: 'Edited align="left" caption',
                  align: 'right',
                  width: 320,
                  widthPercent: 60,
                },
              }
            : node.type === 'paragraph'
              ? { ...node, content: [{ type: 'text' as const, text: 'Neighbor edited' }] }
              : node,
        ),
      };

      expect(session.execute({ type: 'page.setDoc', id: pageId, doc: edited, now: 40 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const saved = vault.text('Image note.md')!;
      expect(saved).toContain('Neighbor edited');
      expect(saved).not.toContain('image-width:');
      expect(saved).toContain(
        `<!-- morrow:image caption='Edited align=&quot;left&quot; caption' align='right' width='60%' -->`,
      );
      expect(saved).toContain(`![Synthetic accessible description|320](${imagePath})`);
      expect(Array.from(new Uint8Array((await vault.readBytes(imagePath))!))).toEqual(
        Array.from(originalBytes),
      );
      expect(saved).not.toContain(originalImageBytes);

      await session.close();
      const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), {
        delayMs: 0,
      });
      if (!reopenedResult.ok) throw new Error(reopenedResult.error);
      const reopened = reopenedResult.value;
      try {
        const reopenedId = pageIdByTitle(reopened, 'Image note');
        expect(reopened.protectedReasons.has(reopenedId)).toBe(false);
        const image = reopened.getState().docs[reopenedId]!.content!.find((node) => node.type === 'image');
        expect(image?.attrs).toMatchObject({
          alt: 'Synthetic accessible description',
          caption: 'Edited align="left" caption',
          align: 'right',
          width: 320,
          widthPercent: 60,
        });
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('keeps unrepresentable crop markers protected without touching note or image bytes', async () => {
    const imagePath = 'attachments/synthetic-picture.png';
    const source =
      '<!-- morrow:image align="right" caption="Legacy crop" crop="0.1,0.2,0.8,0.7" width="50%" -->\n' +
      `![Synthetic accessible description|320](${imagePath})\n`;
    const originalImageBytes = 'Synthetic original image bytes';
    const vault = new MemoryVault({
      'Protected image.md': source,
      [imagePath]: originalImageBytes,
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;

    try {
      const pageId = pageIdByTitle(session, 'Protected image');
      expect(session.protectedReasons.get(pageId)).toMatch(/Morrow block marker/i);
      const doc = session.getState().docs[pageId]!;
      const result = session.execute({
        type: 'page.setDoc',
        id: pageId,
        doc: { ...doc, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Overwrite' }] }] },
        now: 41,
      });

      expect(result.ok).toBe(false);
      expect(await session.flush()).toBe(true);
      expect(vault.text('Protected image.md')).toBe(source);
      expect(Array.from(new Uint8Array((await vault.readBytes(imagePath))!))).toEqual(
        Array.from(new TextEncoder().encode(originalImageBytes)),
      );
    } finally {
      await session.close();
    }
  });

  it('protects a marker attached to prose instead of rewriting the paragraph around its image', async () => {
    const imagePath = 'attachments/synthetic-picture.png';
    const source =
      '<!-- morrow:image caption="Inline prose" -->\n' +
      `Before ![Synthetic accessible description](${imagePath}) after.\n`;
    const originalImageBytes = 'Synthetic original image bytes';
    const vault = new MemoryVault({
      'Inline prose.md': source,
      [imagePath]: originalImageBytes,
    });
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;

    try {
      const pageId = pageIdByTitle(session, 'Inline prose');
      expect(session.protectedReasons.get(pageId)).toMatch(/Morrow block marker/i);
      const doc = session.getState().docs[pageId]!;
      expect(
        session.execute({
          type: 'page.setDoc',
          id: pageId,
          doc: { ...doc, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Overwrite' }] }] },
          now: 42,
        }).ok,
      ).toBe(false);
      expect(await session.flush()).toBe(true);
      expect(vault.text('Inline prose.md')).toBe(source);
      expect(Array.from(new Uint8Array((await vault.readBytes(imagePath))!))).toEqual(
        Array.from(new TextEncoder().encode(originalImageBytes)),
      );
    } finally {
      await session.close();
    }
  });
});
