import type { DocNode } from '../../core/model';
import { docToMarkdown } from '../../core/markdown/serialize';
import { findUnrepresentablePageContent, localImageAttachmentResolver } from '../../core/vault/compatibility';
import { dirname, isImagePath, relativePath } from '../../core/vault/paths';
import { validateVaultFilePath } from '../../core/vaultFiles';

/** Tests the exact Markdown the 2.3 serializer would write before exposing caption editing. */
export function canSerializeImageCaption(
  pagePath: string,
  imagePath: string,
  attrs: Record<string, unknown>,
  caption = 'Morrow caption',
): boolean {
  const page = validateVaultFilePath(pagePath);
  const image = validateVaultFilePath(imagePath);
  if (!page.ok || !page.value.toLowerCase().endsWith('.md') || !image.ok || !isImagePath(image.value)) return false;

  const target = image.value;
  const markdown = docToMarkdown(
    {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: { ...attrs, fileId: target, src: null, caption },
        },
      ],
    } satisfies DocNode,
    { filePath: (fileId) => (fileId === target ? relativePath(dirname(page.value), target) : null) },
  );
  return (
    findUnrepresentablePageContent(markdown, {
      resolveAttachmentHref: localImageAttachmentResolver(page.value, [target]),
    }) === null
  );
}
