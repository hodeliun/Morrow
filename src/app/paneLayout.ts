// Pane-tree model adapted from hodeliun/Morrow v1.3.0-fork.1.2.0
// (778c6b6ef7d30aad8678dbbb50fdcab6bc1106).
export const DEFAULT_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.8;
export const MAX_VISIBLE_PANES = 4;

export type PanePreset = 'single' | 'two-columns' | 'one-left-two-right' | 'two-by-two';
export type PaneDropPosition = 'center' | 'left' | 'right' | 'top' | 'bottom';
export type PaneDropEdge = Exclude<PaneDropPosition, 'center'>;

export interface PaneTabInstance<TTarget = unknown> {
  readonly id: string;
  readonly groupId: string;
  readonly target: TTarget;
  readonly back: readonly TTarget[];
  readonly forward: readonly TTarget[];
  readonly pinned?: boolean;
}

export interface PaneLeaf {
  readonly kind: 'leaf';
  readonly id: string;
  readonly tabId: string | null;
}

export interface PaneSplit {
  readonly kind: 'split';
  readonly id: string;
  readonly axis: 'columns' | 'rows';
  readonly ratio: number;
  readonly first: PaneNode;
  readonly second: PaneNode;
}

export type PaneNode = PaneLeaf | PaneSplit;

export interface PaneLayout<TTab extends PaneTabInstance = PaneTabInstance> {
  readonly id: string;
  readonly root: PaneNode;
  readonly focusedPaneId: string;
  readonly topologyRevision: number;
  readonly tabs: readonly TTab[];
}

export interface PaneResizeSession {
  readonly layoutId: string;
  readonly splitId: string;
  readonly topologyRevision: number;
  readonly initialRatio: number;
}

export interface LegacyPaneHistory {
  readonly hash: string;
  readonly back: readonly string[];
  readonly forward: readonly string[];
}

export interface LegacySplitTab extends LegacyPaneHistory {
  readonly id: string;
  readonly side?: LegacyPaneHistory | null;
  readonly pinned?: boolean;
}

export interface LegacySplitState {
  readonly tabs: readonly LegacySplitTab[];
  readonly active: string;
  readonly pane: 'main' | 'side';
}

export type PaneLayoutIssue =
  | 'empty-layout-id'
  | 'invalid-node'
  | 'duplicate-node-id'
  | 'invalid-split-axis'
  | 'invalid-split-ratio'
  | 'split-missing-child'
  | 'too-many-panes'
  | 'duplicate-tab-id'
  | 'duplicate-tab-assignment'
  | 'unknown-tab-assignment'
  | 'focused-pane-missing';

const paneId = (layoutId: string, slot: number) => `${layoutId}:pane:${slot}`;
const splitId = (layoutId: string, branch: string) => `${layoutId}:split:${branch}`;

function assertLayoutId(layoutId: string): void {
  if (!layoutId.trim()) throw new Error('A pane layout needs a stable id.');
}

function leaf(layoutId: string, slot: number, tabId: string | null = null): PaneLeaf {
  return { kind: 'leaf', id: paneId(layoutId, slot), tabId };
}

function split(
  layoutId: string,
  axis: PaneSplit['axis'],
  first: PaneNode,
  second: PaneNode,
  ratio: number,
): PaneSplit {
  return splitAt(layoutId, 'root', axis, first, second, ratio);
}

function splitAt(
  layoutId: string,
  branch: string,
  axis: PaneSplit['axis'],
  first: PaneNode,
  second: PaneNode,
  ratio = DEFAULT_SPLIT_RATIO,
): PaneSplit {
  return { kind: 'split', id: splitId(layoutId, branch), axis, ratio, first, second };
}

export function isSideInstanceIdFor(mainId: string, candidateId: string): boolean {
  const base = `${mainId}:side`;
  if (candidateId === base) return true;
  const suffixPrefix = `${base}:`;
  if (!candidateId.startsWith(suffixPrefix)) return false;
  const suffix = candidateId.slice(suffixPrefix.length);
  return /^(?:[2-9]|[1-9]\d+)$/.test(suffix);
}

export function allocateSideInstanceId(mainId: string, usedIds: Set<string>): string {
  const base = `${mainId}:side`;
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) candidate = `${base}:${suffix++}`;
  usedIds.add(candidate);
  return candidate;
}

function legacyTabInstance(id: string, groupId: string, history: LegacyPaneHistory): PaneTabInstance<string> {
  return {
    id,
    groupId,
    target: history.hash,
    back: [...history.back],
    forward: [...history.forward],
  };
}

export function clampSplitRatio(ratio: number): number {
  return Number.isFinite(ratio)
    ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio))
    : DEFAULT_SPLIT_RATIO;
}

export function paneSplitRatioForKey(
  axis: PaneSplit['axis'],
  ratio: number,
  key: string,
  shiftKey = false,
): number | null {
  if (key === 'Home') return MIN_SPLIT_RATIO;
  if (key === 'End') return MAX_SPLIT_RATIO;
  const decrement = axis === 'columns' ? key === 'ArrowLeft' : key === 'ArrowUp';
  const increment = axis === 'columns' ? key === 'ArrowRight' : key === 'ArrowDown';
  if (!decrement && !increment) return null;
  const step = shiftKey ? 0.05 : 0.01;
  return clampSplitRatio(ratio + (increment ? step : -step));
}

export function paneSplitRatioAfterPointerDelta(
  initialRatio: number,
  startCoordinate: number,
  currentCoordinate: number,
  extent: number,
): number {
  if (
    !Number.isFinite(initialRatio) ||
    !Number.isFinite(startCoordinate) ||
    !Number.isFinite(currentCoordinate) ||
    !Number.isFinite(extent) ||
    extent <= 0
  )
    return clampSplitRatio(initialRatio);
  return clampSplitRatio(initialRatio + (currentCoordinate - startCoordinate) / extent);
}

export function findPaneSplit(node: PaneNode, splitId: string): PaneSplit | null {
  if (node.kind === 'leaf') return null;
  if (node.id === splitId) return node;
  return findPaneSplit(node.first, splitId) ?? findPaneSplit(node.second, splitId);
}

export function updatePaneSplitRatio<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  splitId: string,
  ratio: number,
): PaneLayout<TTab> | null {
  const clamped = clampSplitRatio(ratio);
  let found = false;
  const update = (node: PaneNode): PaneNode => {
    if (node.kind === 'leaf') return node;
    if (node.id === splitId) {
      found = true;
      return node.ratio === clamped ? node : { ...node, ratio: clamped };
    }
    const first = update(node.first);
    const second = update(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  const root = update(layout.root);
  if (!found) return null;
  return root === layout.root ? layout : { ...layout, root };
}

export function beginPaneResize(layout: PaneLayout, splitId: string): PaneResizeSession | null {
  const split = findPaneSplit(layout.root, splitId);
  return split
    ? {
        layoutId: layout.id,
        splitId,
        topologyRevision: layout.topologyRevision,
        initialRatio: split.ratio,
      }
    : null;
}

function setPaneSplitRatio<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  splitId: string,
  ratio: number,
): PaneLayout<TTab> {
  if (!Number.isFinite(ratio)) return layout;
  return updatePaneSplitRatio(layout, splitId, ratio) ?? layout;
}

export function previewPaneResize<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  session: PaneResizeSession,
  ratio: number,
): PaneLayout<TTab> {
  if (session.layoutId !== layout.id || session.topologyRevision !== layout.topologyRevision) return layout;
  return setPaneSplitRatio(layout, session.splitId, ratio);
}

export function cancelPaneResize<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  session: PaneResizeSession,
): PaneLayout<TTab> {
  if (session.layoutId !== layout.id || session.topologyRevision !== layout.topologyRevision) return layout;
  return setPaneSplitRatio(layout, session.splitId, session.initialRatio);
}

export function resetPaneSplit<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  splitId: string,
): PaneLayout<TTab> {
  return setPaneSplitRatio(layout, splitId, DEFAULT_SPLIT_RATIO);
}

function walkLeaves(node: PaneNode): PaneLeaf[] {
  return node.kind === 'leaf' ? [node] : [...walkLeaves(node.first), ...walkLeaves(node.second)];
}

export function visiblePaneLeaves(layout: PaneLayout): readonly PaneLeaf[] {
  return walkLeaves(layout.root);
}

function replaceLeafAssignments(
  node: PaneNode,
  assignments: ReadonlyMap<string, string | null>,
): PaneNode {
  if (node.kind === 'leaf') {
    const tabId = assignments.get(node.id);
    return tabId === undefined ? node : { ...node, tabId };
  }
  const first = replaceLeafAssignments(node.first, assignments);
  const second = replaceLeafAssignments(node.second, assignments);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

/** Moves one registered tab instance into a visible pane, swapping with its current occupant. */
export function assignPaneTab<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  paneId: string,
  tabId: string,
): PaneLayout<TTab> | null {
  if (!layout.tabs.some((tab) => tab.id === tabId)) return null;
  const leaves = visiblePaneLeaves(layout);
  const target = leaves.find((leaf) => leaf.id === paneId);
  if (!target) return null;
  const source = leaves.find((leaf) => leaf.tabId === tabId);
  if (source?.id === target.id) {
    return layout.focusedPaneId === paneId ? layout : { ...layout, focusedPaneId: paneId };
  }

  const assignments = new Map<string, string | null>([[paneId, tabId]]);
  if (source) assignments.set(source.id, target.tabId);
  const root = replaceLeafAssignments(layout.root, assignments);
  return {
    ...layout,
    root,
    focusedPaneId: paneId,
  };
}

/** Splits a pane at the requested edge and places the dragged tab in the new leaf. */
export function splitPaneWithTab<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  paneId: string,
  tabId: string,
  edge: PaneDropEdge,
): PaneLayout<TTab> | null {
  if (
    visiblePaneLeaves(layout).length >= MAX_VISIBLE_PANES ||
    !layout.tabs.some((tab) => tab.id === tabId)
  )
    return null;
  const target = visiblePaneLeaves(layout).find((leaf) => leaf.id === paneId);
  if (!target) return null;
  const source = visiblePaneLeaves(layout).find((leaf) => leaf.tabId === tabId);

  const nodeIds = new Set<string>();
  const collectNodeIds = (node: PaneNode) => {
    nodeIds.add(node.id);
    if (node.kind === 'split') {
      collectNodeIds(node.first);
      collectNodeIds(node.second);
    }
  };
  collectNodeIds(layout.root);
  const allocateNodeId = (kind: 'pane' | 'split') => {
    const base = `drop:${layout.topologyRevision + 1}:${kind}`;
    let candidate = base;
    let suffix = 2;
    while (nodeIds.has(candidate)) candidate = `${base}:${suffix++}`;
    nodeIds.add(candidate);
    return candidate;
  };
  const newPaneId = allocateNodeId('pane');
  const newSplitId = allocateNodeId('split');
  const newLeaf: PaneLeaf = { kind: 'leaf', id: newPaneId, tabId };

  let root = source ? replaceLeafAssignments(layout.root, new Map([[source.id, null]])) : layout.root;
  const replaceTarget = (node: PaneNode): PaneNode => {
    if (node.kind === 'leaf') {
      if (node.id !== paneId) return node;
      const existing: PaneLeaf = { ...node };
      const first = edge === 'left' || edge === 'top' ? newLeaf : existing;
      const second = edge === 'left' || edge === 'top' ? existing : newLeaf;
      return {
        kind: 'split',
        id: newSplitId,
        axis: edge === 'left' || edge === 'right' ? 'columns' : 'rows',
        ratio: DEFAULT_SPLIT_RATIO,
        first,
        second,
      };
    }
    const first = replaceTarget(node.first);
    const second = replaceTarget(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  root = replaceTarget(root);
  const next: PaneLayout<TTab> = {
    ...layout,
    root,
    focusedPaneId: newPaneId,
    topologyRevision: layout.topologyRevision + 1,
  };
  return validatePaneLayout(next).length === 0 ? next : null;
}

/** Converts normalized pointer coordinates into a center or edge drop target. */
export function paneDropPositionFromPoint(
  xRatio: number,
  yRatio: number,
  edgeThreshold = 0.22,
): PaneDropPosition {
  if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return 'center';
  const x = Math.max(0, Math.min(1, xRatio));
  const y = Math.max(0, Math.min(1, yRatio));
  const edges: Array<{ position: PaneDropEdge; distance: number }> = [
    { position: 'left', distance: x },
    { position: 'right', distance: 1 - x },
    { position: 'top', distance: y },
    { position: 'bottom', distance: 1 - y },
  ];
  const nearest = edges.reduce((current, candidate) =>
    candidate.distance < current.distance ? candidate : current,
  );
  return nearest.distance <= edgeThreshold ? nearest.position : 'center';
}

export function panePresetOf(layout: PaneLayout): PanePreset | null {
  const root = layout.root;
  if (root.kind === 'leaf') return 'single';
  if (root.axis !== 'columns') return null;
  if (root.first.kind === 'leaf' && root.second.kind === 'leaf') return 'two-columns';
  if (
    root.first.kind === 'leaf' &&
    root.second.kind === 'split' &&
    root.second.axis === 'rows' &&
    root.second.first.kind === 'leaf' &&
    root.second.second.kind === 'leaf'
  )
    return 'one-left-two-right';
  if (
    root.first.kind === 'split' &&
    root.first.axis === 'rows' &&
    root.first.first.kind === 'leaf' &&
    root.first.second.kind === 'leaf' &&
    root.second.kind === 'split' &&
    root.second.axis === 'rows' &&
    root.second.first.kind === 'leaf' &&
    root.second.second.kind === 'leaf'
  )
    return 'two-by-two';
  return null;
}

function presetRoot(layoutId: string, preset: PanePreset, tabIds: readonly string[]): PaneNode {
  const panes = Array.from({ length: preset === 'single' ? 1 : preset === 'two-columns' ? 2 : preset === 'one-left-two-right' ? 3 : 4 }, (_, index) =>
    leaf(layoutId, index + 1, tabIds[index] ?? null),
  );
  switch (preset) {
    case 'single':
      return panes[0]!;
    case 'two-columns':
      return splitAt(layoutId, 'root', 'columns', panes[0]!, panes[1]!);
    case 'one-left-two-right':
      return splitAt(
        layoutId,
        'root',
        'columns',
        panes[0]!,
        splitAt(layoutId, 'right', 'rows', panes[1]!, panes[2]!),
      );
    case 'two-by-two':
      return splitAt(
        layoutId,
        'root',
        'columns',
        splitAt(layoutId, 'left', 'rows', panes[0]!, panes[1]!),
        splitAt(layoutId, 'right', 'rows', panes[2]!, panes[3]!),
      );
  }
}

export function applyPanePresetPreservingAssignments<TTab extends PaneTabInstance>(
  layout: PaneLayout<TTab>,
  preset: PanePreset,
): PaneLayout<TTab> {
  if (panePresetOf(layout) === preset) return layout;
  const count = preset === 'single' ? 1 : preset === 'two-columns' ? 2 : preset === 'one-left-two-right' ? 3 : 4;
  const oldLeaves = visiblePaneLeaves(layout);
  const assignedIds = oldLeaves.flatMap((pane) => (pane.tabId ? [pane.tabId] : []));
  const focusedId = oldLeaves.find((pane) => pane.id === layout.focusedPaneId)?.tabId ?? null;
  let retained = assignedIds;
  if (count === 1 && focusedId) retained = [focusedId, ...assignedIds.filter((id) => id !== focusedId)];
  else if (count < assignedIds.length && focusedId && !assignedIds.slice(0, count).includes(focusedId)) {
    retained = [assignedIds[0]!, focusedId, ...assignedIds.slice(1).filter((id) => id !== focusedId)];
  }
  const tabIds = retained.slice(0, count);
  const root = presetRoot(layout.id, preset, tabIds);
  const nextLeaves = walkLeaves(root);
  const focusedPaneId = nextLeaves.find((pane) => pane.tabId === focusedId)?.id ?? nextLeaves[0]!.id;
  return {
    ...layout,
    root,
    focusedPaneId,
    topologyRevision: layout.topologyRevision + 1,
  };
}

export function validatePaneLayout(layout: PaneLayout): readonly PaneLayoutIssue[] {
  const issues = new Set<PaneLayoutIssue>();
  if (!layout.id.trim()) issues.add('empty-layout-id');
  const nodeIds = new Set<string>();
  const leaves: PaneLeaf[] = [];
  const visit = (node: PaneNode | null | undefined): void => {
    if (!node || typeof node !== 'object') {
      issues.add('invalid-node');
      return;
    }
    if (!node.id || nodeIds.has(node.id)) issues.add('duplicate-node-id');
    nodeIds.add(node.id);
    if (node.kind === 'leaf') {
      leaves.push(node);
      return;
    }
    if (node.kind !== 'split') {
      issues.add('invalid-node');
      return;
    }
    if (node.axis !== 'columns' && node.axis !== 'rows') issues.add('invalid-split-axis');
    if (!Number.isFinite(node.ratio) || node.ratio < MIN_SPLIT_RATIO || node.ratio > MAX_SPLIT_RATIO)
      issues.add('invalid-split-ratio');
    if (!node.first || !node.second) {
      issues.add('split-missing-child');
      return;
    }
    visit(node.first);
    visit(node.second);
  };
  visit(layout.root);
  if (leaves.length > MAX_VISIBLE_PANES) issues.add('too-many-panes');

  const tabIds = new Set<string>();
  for (const tab of layout.tabs) {
    if (tabIds.has(tab.id)) issues.add('duplicate-tab-id');
    tabIds.add(tab.id);
  }
  const assigned = new Set<string>();
  for (const pane of leaves) {
    if (pane.tabId === null) continue;
    if (!tabIds.has(pane.tabId)) issues.add('unknown-tab-assignment');
    if (assigned.has(pane.tabId)) issues.add('duplicate-tab-assignment');
    assigned.add(pane.tabId);
  }
  if (!leaves.some((pane) => pane.id === layout.focusedPaneId)) issues.add('focused-pane-missing');
  return [...issues];
}

export function migrateLegacySplit(
  layoutId: string,
  legacy: LegacySplitState,
  splitShare: number,
): PaneLayout<PaneTabInstance<string>> {
  assertLayoutId(layoutId);
  if (new Set(legacy.tabs.map((tab) => tab.id)).size !== legacy.tabs.length)
    throw new Error('Legacy tab ids must be unique.');
  const active = legacy.tabs.find((tab) => tab.id === legacy.active);
  if (!active) throw new Error('The legacy active tab must exist.');

  const usedIds = new Set(legacy.tabs.map((tab) => tab.id));
  const sideIds = new Map<string, string>();
  for (const tab of legacy.tabs) {
    if (tab.side) sideIds.set(tab.id, allocateSideInstanceId(tab.id, usedIds));
  }
  const tabs = legacy.tabs.flatMap((tab) => {
    const main = { ...legacyTabInstance(tab.id, tab.id, tab), ...(tab.pinned ? { pinned: true } : {}) };
    const sideId = sideIds.get(tab.id);
    return tab.side && sideId ? [main, legacyTabInstance(sideId, tab.id, tab.side)] : [main];
  });

  const activeSideId = sideIds.get(active.id);
  const ratio = clampSplitRatio(splitShare);
  const root =
    active.side && activeSideId
      ? split(layoutId, 'columns', leaf(layoutId, 1, active.id), leaf(layoutId, 2, activeSideId), ratio)
      : leaf(layoutId, 1, active.id);
  return {
    id: layoutId,
    root,
    focusedPaneId: paneId(layoutId, legacy.pane === 'side' && activeSideId ? 2 : 1),
    topologyRevision: 0,
    tabs,
  };
}
