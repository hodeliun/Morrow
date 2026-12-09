type TreeNode = {
  type?: unknown;
  text?: unknown;
  attrs?: unknown;
  marks?: unknown;
  content?: unknown;
  forEach?: (callback: (child: TreeNode) => void) => void;
};

const LIST_BACKGROUND_OWNERS = new Set(['bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem']);

function treeNode(value: unknown): TreeNode | null {
  return value !== null && typeof value === 'object' ? (value as TreeNode) : null;
}

function typeName(node: TreeNode): string {
  if (typeof node.type === 'string') return node.type;
  if (node.type && typeof node.type === 'object' && 'name' in node.type) {
    const name = (node.type as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

function attributes(node: TreeNode): Record<string, unknown> {
  return node.attrs !== null && typeof node.attrs === 'object' ? (node.attrs as Record<string, unknown>) : {};
}

function visitChildren(node: TreeNode, visit: (child: TreeNode) => void): void {
  if (Array.isArray(node.content)) {
    for (const value of node.content) {
      const child = treeNode(value);
      if (child) visit(child);
    }
    return;
  }
  if (typeof node.forEach === 'function') {
    node.forEach(visit);
  }
}

function paragraphChildren(node: TreeNode): TreeNode[] {
  const result: TreeNode[] = [];
  visitChildren(node, (child) => result.push(child));
  return result;
}

function isEmptyParagraph(node: TreeNode, content: TreeNode[]): boolean {
  if (typeName(node) !== 'paragraph') return false;
  if (content.length === 0) return true;
  if (content.length !== 1) return false;
  const only = content[0]!;
  return typeName(only) === 'hardBreak' || (typeName(only) === 'text' && String(only.text ?? '') === '');
}

export function isUnsupportedEmptyParagraphShape(value: unknown): boolean {
  const node = treeNode(value);
  if (!node || typeName(node) !== 'paragraph') return false;
  const content = paragraphChildren(node);
  if (isEmptyParagraph(node, content)) return false;
  return content.every(
    (child) => typeName(child) === 'hardBreak' || (typeName(child) === 'text' && !(String(child.text ?? '')).trim()),
  );
}

export function hasUnsupportedEmptyParagraphShape(root: unknown): boolean {
  const node = treeNode(root);
  if (!node) return false;
  if (isUnsupportedEmptyParagraphShape(node)) return true;
  let unsupported = false;
  visitChildren(node, (child) => {
    if (!unsupported && hasUnsupportedEmptyParagraphShape(child)) unsupported = true;
  });
  return unsupported;
}

function hasMeaningfulParagraphAttributes(node: TreeNode): boolean {
  return Object.entries(attributes(node)).some(([key, value]) => {
    if (value === undefined || value === null) return false;
    if (key === 'align' && value === 'left') return false;
    if (key === 'embedTitle' && value === true) return false;
    return true;
  });
}

function nodeSignature(node: TreeNode): unknown {
  return {
    type: typeName(node),
    ...(node.text !== undefined ? { text: node.text } : {}),
    ...(node.attrs && typeof node.attrs === 'object' ? { attrs: node.attrs } : {}),
    ...(Array.isArray(node.marks)
      ? {
          marks: node.marks.map((mark) => {
            const value = treeNode(mark);
            return value ? { type: typeName(value), attrs: attributes(value) } : mark;
          }),
        }
      : {}),
    content: paragraphChildren(node).map(nodeSignature),
  };
}

function collectIssueKeys(
  root: unknown,
  inheritedBackgrounds: Array<{ type: string; color: unknown }>,
  issues: string[],
): void {
  const node = treeNode(root);
  if (!node) return;
  const type = typeName(node);
  const attrs = attributes(node);
  const backgrounds =
    LIST_BACKGROUND_OWNERS.has(type) && attrs.backgroundColor != null
      ? [...inheritedBackgrounds, { type, color: attrs.backgroundColor }]
      : inheritedBackgrounds;
  if (
    type === 'paragraph' &&
    isUnsupportedEmptyParagraphShape(node) &&
    (hasMeaningfulParagraphAttributes(node) || backgrounds.length > 0)
  ) {
    issues.push(JSON.stringify({ paragraph: nodeSignature(node), backgrounds }));
  }
  visitChildren(node, (child) => collectIssueKeys(child, backgrounds, issues));
}

function issueKeys(root: unknown, inheritedBackgrounds: Array<{ type: string; color: unknown }> = []): string[] {
  const issues: string[] = [];
  collectIssueKeys(root, inheritedBackgrounds, issues);
  return issues;
}

/** True when Markdown cannot retain an empty paragraph's meaningful attributes or inherited list color. */
export function hasUnrepresentableEmptyParagraph(root: unknown, inheritedListBackground = false): boolean {
  return issueKeys(root, inheritedListBackground ? [{ type: 'list', color: true }] : []).length > 0;
}

/** Detects an issue newly introduced by a ProseMirror transaction, allowing unrelated edits to legacy state. */
export function introducesUnrepresentableEmptyParagraph(before: unknown, after: unknown): boolean {
  const counts = new Map<string, number>();
  for (const key of issueKeys(before)) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of issueKeys(after)) {
    const remaining = counts.get(key) ?? 0;
    if (remaining === 0) return true;
    counts.set(key, remaining - 1);
  }
  return false;
}
