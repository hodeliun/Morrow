import { describe, expect, it } from 'vitest';
import {
  assignPaneTab,
  applyPanePresetPreservingAssignments,
  beginPaneResize,
  cancelPaneResize,
  findPaneSplit,
  paneSplitRatioForKey,
  paneSplitRatioAfterPointerDelta,
  panePresetOf,
  paneDropPositionFromPoint,
  previewPaneResize,
  resetPaneSplit,
  splitPaneWithTab,
  updatePaneSplitRatio,
  validatePaneLayout,
} from './paneLayout';
import type { PaneLayout, PanePreset, PaneTabInstance } from './paneLayout';

function layoutWithTabs(tabIds: readonly string[]): PaneLayout<PaneTabInstance<string>> {
  const tabs = tabIds.map((id) => ({ id, groupId: id, target: `#/page/${id}`, back: [], forward: [] }));
  const [first, ...rest] = tabs;
  let layout: PaneLayout<PaneTabInstance<string>> = {
    id: 'preset-layout',
    root: { kind: 'leaf', id: 'initial-pane', tabId: first?.id ?? null },
    focusedPaneId: 'initial-pane',
    topologyRevision: 0,
    tabs,
  };
  for (const tab of rest) {
    const preset = panePresetOf(layout) === 'single' ? 'two-columns' : 'two-by-two';
    layout = applyPanePresetPreservingAssignments(layout, preset);
    const leaves = getLeaves(layout);
    const empty = leaves.find((leaf) => leaf.tabId === null);
    if (!empty) break;
    layout = {
      ...layout,
      root: replaceLeaf(layout.root, empty.id, tab.id),
    };
  }
  return layout;
}

function getLeaves(layout: PaneLayout<PaneTabInstance<string>>) {
  const leaves: Array<{ id: string; tabId: string | null }> = [];
  const visit = (node: PaneLayout<PaneTabInstance<string>>['root']) => {
    if (node.kind === 'leaf') leaves.push(node);
    else {
      visit(node.first);
      visit(node.second);
    }
  };
  visit(layout.root);
  return leaves;
}

function replaceLeaf(
  node: PaneLayout<PaneTabInstance<string>>['root'],
  paneId: string,
  tabId: string,
): PaneLayout<PaneTabInstance<string>>['root'] {
  if (node.kind === 'leaf') return node.id === paneId ? { ...node, tabId } : node;
  return {
    ...node,
    first: replaceLeaf(node.first, paneId, tabId),
    second: replaceLeaf(node.second, paneId, tabId),
  };
}

describe('pane layout presets', () => {
  it.each([
    ['single', 1],
    ['two-columns', 2],
    ['one-left-two-right', 3],
    ['two-by-two', 4],
  ] as const)('builds the %s preset with %i real leaf slots', (preset, expectedCount) => {
    const start = layoutWithTabs(['note-a']);
    const layout = applyPanePresetPreservingAssignments(start, preset as PanePreset);

    expect(panePresetOf(layout)).toBe(preset);
    expect(getLeaves(layout)).toHaveLength(expectedCount);
    expect(getLeaves(layout).map((leaf) => leaf.tabId)).toEqual([
      'note-a',
      ...Array.from({ length: expectedCount - 1 }, () => null),
    ]);
    expect(layout.tabs).toBe(start.tabs);
  });

  it('updates only the requested split and clamps its ratio to the published bounds', () => {
    const layout = layoutWithTabs(['note-a', 'note-b', 'note-c', 'note-d']);
    const root = findPaneSplit(layout.root, 'preset-layout:split:root');
    const left = findPaneSplit(layout.root, 'preset-layout:split:left');
    const right = findPaneSplit(layout.root, 'preset-layout:split:right');
    expect(root).not.toBeNull();
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();

    const resized = updatePaneSplitRatio(layout, left!.id, 0.95);

    expect(resized).not.toBeNull();
    expect(findPaneSplit(resized!.root, root!.id)?.ratio).toBe(root!.ratio);
    expect(findPaneSplit(resized!.root, left!.id)?.ratio).toBe(0.8);
    expect(findPaneSplit(resized!.root, right!.id)?.ratio).toBe(right!.ratio);
    expect(resized).toMatchObject({
      focusedPaneId: layout.focusedPaneId,
      topologyRevision: layout.topologyRevision,
      tabs: layout.tabs,
    });
    expect(updatePaneSplitRatio(layout, left!.id, Number.NaN)?.root).toMatchObject({
      first: { ratio: 0.5 },
    });
    expect(updatePaneSplitRatio(layout, 'missing-split', 0.6)).toBeNull();
  });

  it('previews, restores, resets, and invalidates only the selected split gesture', () => {
    const layout = layoutWithTabs(['note-a', 'note-b', 'note-c', 'note-d']);
    const left = findPaneSplit(layout.root, 'preset-layout:split:left')!;
    const root = findPaneSplit(layout.root, 'preset-layout:split:root')!;
    const session = beginPaneResize(layout, left.id)!;
    const preview = previewPaneResize(layout, session, 0.72);

    expect(findPaneSplit(layout.root, left.id)?.ratio).toBe(0.5);
    expect(findPaneSplit(preview.root, left.id)?.ratio).toBe(0.72);
    expect(findPaneSplit(preview.root, root.id)?.ratio).toBe(root.ratio);
    expect(findPaneSplit(resetPaneSplit(preview, left.id).root, left.id)?.ratio).toBe(0.5);
    expect(findPaneSplit(cancelPaneResize(preview, session).root, left.id)?.ratio).toBe(session.initialRatio);

    const changedTopology = applyPanePresetPreservingAssignments(layout, 'two-columns');
    expect(previewPaneResize(changedTopology, session, 0.65)).toBe(changedTopology);
    expect(cancelPaneResize(changedTopology, session)).toBe(changedTopology);
  });

  it('keeps the focused instance and all registered histories when reducing a rich layout', () => {
    const four = layoutWithTabs(['note-a', 'note-b', 'note-c', 'note-d']);
    const [first, , focused] = getLeaves(four);
    const focusedLayout = { ...four, focusedPaneId: focused!.id };
    const tabs = focusedLayout.tabs;
    const histories = tabs.map((tab) => ({ ...tab, back: [`#/${tab.id}-before`] }));
    const rich = { ...focusedLayout, tabs: histories };

    const reduced = applyPanePresetPreservingAssignments(rich, 'two-columns');

    expect(getLeaves(reduced).map((leaf) => leaf.tabId)).toEqual(['note-a', 'note-c']);
    expect(getLeaves(reduced).find((leaf) => leaf.id === reduced.focusedPaneId)?.tabId).toBe('note-c');
    expect(reduced.tabs).toEqual(histories);
    expect(reduced.tabs.map((tab) => tab.back)).toEqual([
      ['#/note-a-before'],
      ['#/note-b-before'],
      ['#/note-c-before'],
      ['#/note-d-before'],
    ]);
    expect(first?.tabId).toBe('note-a');
  });

  it('moves a registered instance into another pane while swapping its previous occupant', () => {
    const base = layoutWithTabs(['note-a', 'note-b', 'note-c']);
    const layout = {
      ...base,
      tabs: base.tabs.map((tab) => ({ ...tab, back: [`#/${tab.id}-before`] })),
    };
    const leaves = getLeaves(layout);
    const moved = assignPaneTab(layout, leaves[1]!.id, 'note-a');

    expect(moved).not.toBeNull();
    expect(getLeaves(moved!).map((leaf) => leaf.tabId)).toEqual(['note-b', 'note-a', 'note-c', null]);
    expect(moved?.focusedPaneId).toBe(leaves[1]!.id);
    expect(moved?.tabs).toBe(layout.tabs);
    expect(moved?.tabs.map((tab) => tab.back)).toEqual([
      ['#/note-a-before'],
      ['#/note-b-before'],
      ['#/note-c-before'],
    ]);
    expect(validatePaneLayout(moved!)).toEqual([]);
  });

  it.each([
    ['left', 'columns', true],
    ['right', 'columns', false],
    ['top', 'rows', true],
    ['bottom', 'rows', false],
  ] as const)('splits a target pane on its %s edge', (edge, axis, newLeafFirst) => {
    const base = layoutWithTabs(['note-a', 'note-b']);
    const leaves = getLeaves(base);
    const splitLayout = splitPaneWithTab(base, leaves[0]!.id, 'note-b', edge);

    expect(splitLayout).not.toBeNull();
    expect(getLeaves(splitLayout!)).toHaveLength(3);
    expect(splitLayout?.root.kind).toBe('split');
    const splitNode = findPaneSplit(splitLayout!.root, `drop:${base.topologyRevision + 1}:split`);
    expect(splitNode?.axis).toBe(axis);
    if (splitNode) {
      expect(splitNode.first.kind === 'leaf' && splitNode.first.tabId === 'note-b').toBe(newLeafFirst);
      expect(splitNode.second.kind === 'leaf' && splitNode.second.tabId === 'note-b').toBe(!newLeafFirst);
    }
    expect(getLeaves(splitLayout!).map((leaf) => leaf.tabId).sort()).toEqual(
      ['note-a', null, 'note-b'].sort(),
    );
    expect(splitLayout?.tabs).toBe(base.tabs);
    expect(validatePaneLayout(splitLayout!)).toEqual([]);
  });

  it('splits the pane that already owns the dragged instance and leaves that pane empty', () => {
    const base = layoutWithTabs(['note-a', 'note-b']);
    const first = getLeaves(base)[0]!;
    const splitLayout = splitPaneWithTab(base, first.id, 'note-a', 'right');

    expect(splitLayout).not.toBeNull();
    expect(getLeaves(splitLayout!).map((leaf) => leaf.tabId)).toEqual([null, 'note-a', 'note-b']);
    const children = findPaneSplit(splitLayout!.root, `drop:${base.topologyRevision + 1}:split`);
    expect(children?.first).toMatchObject({ kind: 'leaf', id: first.id, tabId: null });
    expect(children?.second).toMatchObject({ kind: 'leaf', tabId: 'note-a' });
    expect(splitLayout?.focusedPaneId).toBe(children?.second.id);
    expect(validatePaneLayout(splitLayout!)).toEqual([]);
  });

  it('rejects a fifth visible pane and classifies center versus edge drop points', () => {
    const four = layoutWithTabs(['note-a', 'note-b', 'note-c', 'note-d']);
    const first = getLeaves(four)[0]!;
    expect(splitPaneWithTab(four, first.id, 'note-d', 'left')).toBeNull();
    expect(paneDropPositionFromPoint(0.5, 0.5)).toBe('center');
    expect(paneDropPositionFromPoint(0.05, 0.48)).toBe('left');
    expect(paneDropPositionFromPoint(0.95, 0.48)).toBe('right');
    expect(paneDropPositionFromPoint(0.48, 0.05)).toBe('top');
    expect(paneDropPositionFromPoint(0.48, 0.95)).toBe('bottom');
    expect(paneDropPositionFromPoint(Number.NaN, 0.5)).toBe('center');
  });
});

describe('pane split keyboard resizing', () => {
  it.each([
    ['columns', 0.5, 'ArrowLeft', false, 0.49],
    ['columns', 0.5, 'ArrowRight', true, 0.55],
    ['rows', 0.5, 'ArrowUp', false, 0.49],
    ['rows', 0.5, 'ArrowDown', true, 0.55],
    ['columns', 0.2, 'ArrowLeft', false, 0.2],
    ['rows', 0.8, 'ArrowDown', false, 0.8],
    ['columns', 0.5, 'Home', false, 0.2],
    ['rows', 0.5, 'End', false, 0.8],
  ] as const)('maps %s %s to %s', (axis, ratio, key, shiftKey, expected) => {
    expect(paneSplitRatioForKey(axis, ratio, key, shiftKey)).toBeCloseTo(expected);
  });

  it('ignores keys that do not adjust the current axis', () => {
    expect(paneSplitRatioForKey('columns', 0.5, 'ArrowUp')).toBeNull();
    expect(paneSplitRatioForKey('rows', 0.5, 'ArrowRight')).toBeNull();
    expect(paneSplitRatioForKey('columns', 0.5, 'Escape')).toBeNull();
  });
});

describe('pane split pointer resizing', () => {
  it.each([
    [0.63, 403, 403, 800, 0.63],
    [0.63, 403, 406, 800, 0.63375],
    [0.25, 210, 206, 400, 0.24],
    [0.79, 100, 200, 100, 0.8],
  ])('uses movement from the press point instead of the hitbox position', (ratio, start, current, extent, expected) => {
    expect(paneSplitRatioAfterPointerDelta(ratio, start, current, extent)).toBeCloseTo(expected);
  });

  it('does not move for a stationary click, including one off the divider center', () => {
    for (const offset of [-4, -3, 0, 3, 4]) {
      const start = 402 + offset;
      expect(paneSplitRatioAfterPointerDelta(0.5, start, start, 800)).toBe(0.5);
    }
  });
});
