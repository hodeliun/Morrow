import { isRecord } from '../core/doc';
import { displayTitle } from '../core/model';
import type { PageId, WorkspaceState } from '../core/model';
import { isEffectivelyTrashed } from '../core/tree';
import {
  isValidNoteStyle,
  matchesAppliedNoteStyleValues,
  resolveDefaultNoteStyle,
} from '../core/noteStyle';
import type { NoteStyle, StoredNoteStyle } from '../core/noteStyle';
import type { NoteStyleHostAuthorization, WorkspaceSession } from '../storage/session';
import type { NoteStyleRestoreContext } from '../storage/repository';
import { getPreferences, subscribePreferences } from './platform/preferences';
import { getSession, getWorkspaceSessionGeneration, subscribeWorkspaceSession } from './workspace';

export type NoteStyleBatchMode = 'preserve' | 'overwrite';
export type NoteStyleBatchConfirmationStatus = 'confirmed' | 'refused' | 'unattempted';
export type NoteStyleBatchUndoStatus = 'restored' | 'skipped' | 'refused' | 'unattempted';

export interface NoteStyleBatchSummary {
  readonly mode: NoteStyleBatchMode;
  readonly candidateCount: number;
  readonly titles: readonly string[];
  readonly preservedCount: number;
  readonly noOpCount: number;
  readonly protectedPageCount: number;
  readonly protectedFormatCount: number;
  readonly unsupportedSourceCount: number;
  readonly unsupportedContainerCount: number;
}

export interface NoteStyleBatchPreview {
  readonly summary: NoteStyleBatchSummary;
}

export interface NoteStyleBatchOutcome {
  readonly title: string;
  readonly order: number;
  readonly status: NoteStyleBatchConfirmationStatus;
}

export interface NoteStyleBatchConfirmationResult {
  readonly stale: boolean;
  readonly blocked: boolean;
  readonly outcomes: readonly NoteStyleBatchOutcome[];
  readonly confirmedCount: number;
  readonly refusedCount: number;
  readonly unattemptedCount: number;
}

export interface NoteStyleBatchUndoOutcome {
  readonly title: string;
  readonly order: number;
  readonly status: NoteStyleBatchUndoStatus;
}

export interface NoteStyleBatchUndoResult {
  readonly blocked: boolean;
  readonly outcomes: readonly NoteStyleBatchUndoOutcome[];
  readonly restoredCount: number;
  readonly skippedCount: number;
  readonly refusedCount: number;
  readonly unattemptedCount: number;
}

interface Runtime {
  getSession(): WorkspaceSession;
  getGeneration(): number;
  getDefaultStyle(): NoteStyle;
  subscribeWorkspace(listener: () => void): () => void;
  subscribePreferences(listener: () => void): () => void;
}

interface Scope {
  readonly session: WorkspaceSession;
  readonly generation: number;
}

interface Target {
  readonly id: PageId;
  readonly revision: string;
  readonly title: string;
  readonly order: number;
}

interface BuiltPreview {
  readonly targets: readonly Target[];
  readonly summary: NoteStyleBatchSummary;
  readonly eligibilityKey: string;
  readonly style: StoredNoteStyle;
}

interface PreviewLease {
  readonly scope: Scope;
  readonly built: BuiltPreview;
  readonly styleKey: string;
  consumed: boolean;
}

interface ReceiptItem {
  readonly id: PageId;
  readonly title: string;
  readonly order: number;
  readonly appliedStyle: StoredNoteStyle;
  readonly restoreContext: NoteStyleRestoreContext;
}

interface UndoReceipt {
  readonly scope: Scope;
  readonly writes: readonly ReceiptItem[];
}

interface Execution {
  readonly scope: Scope;
  invalid: boolean;
  readonly cleanup: Array<() => void>;
}

const STYLE_FIELDS = ['font', 'fontSize', 'lineHeight', 'blockSpacing', 'width'] as const;
const previewLeases = new WeakMap<NoteStyleBatchPreview, PreviewLease>();

const defaultRuntime: Runtime = {
  getSession,
  getGeneration: getWorkspaceSessionGeneration,
  getDefaultStyle: () => {
    const preferences = getPreferences();
    return resolveDefaultNoteStyle(preferences.defaultNoteStyle, preferences.font, preferences.width);
  },
  subscribeWorkspace: subscribeWorkspaceSession,
  subscribePreferences,
};

function styleFields(style: NoteStyle): StoredNoteStyle {
  return {
    font: style.font,
    fontSize: style.fontSize,
    lineHeight: style.lineHeight,
    blockSpacing: style.blockSpacing,
    width: style.width,
  };
}

function styleKey(style: NoteStyle): string {
  return JSON.stringify(styleFields(style));
}

function sameStyle(first: unknown, second: StoredNoteStyle): boolean {
  return isRecord(first) && STYLE_FIELDS.every((field) => first[field] === second[field]);
}

function hasExactStoredStyle(value: unknown): value is Record<string, unknown> & NoteStyle {
  return (
    isRecord(value) && STYLE_FIELDS.every((field) => Object.hasOwn(value, field)) && isValidNoteStyle(value)
  );
}

function noteStyleKey(extra: Readonly<Record<string, unknown>>): string | undefined {
  return Object.keys(extra).find((key) => key.toLowerCase() === 'morrownoteStyle'.toLowerCase());
}

function isDatabaseRow(page: WorkspaceState['pages'][PageId], pages: WorkspaceState['pages']): boolean {
  const parent = page.parentId ? pages[page.parentId] : undefined;
  return parent?.kind === 'database';
}

function isProtectedPage(session: WorkspaceSession, page: WorkspaceState['pages'][PageId]): boolean {
  const parent = page.parentId ? session.getState().pages[page.parentId] : undefined;
  return (
    page.encrypted ||
    session.unreadable.has(page.id) ||
    session.protectedReasons.has(page.id) ||
    Boolean(parent && (session.unreadable.has(parent.id) || session.protectedReasons.has(parent.id))) ||
    isDatabaseRow(page, session.getState().pages)
  );
}

function hasUnconfirmedChanges(session: WorkspaceSession): boolean {
  return session.saveStatus.state !== 'saved';
}

function canMutate(session: WorkspaceSession): boolean {
  try {
    return !session.isClosed && !session.isMutationFenced && !hasUnconfirmedChanges(session);
  } catch {
    return false;
  }
}

function makeScope(runtime: Runtime): Scope | null {
  try {
    const session = runtime.getSession();
    if (session.isClosed) return null;
    return { session, generation: runtime.getGeneration() };
  } catch {
    return null;
  }
}

function sameScope(first: Scope | null, second: Scope | null): boolean {
  return Boolean(
    first && second && first.session === second.session && first.generation === second.generation,
  );
}

function buildPreview(
  session: WorkspaceSession,
  mode: NoteStyleBatchMode,
  inputStyle: NoteStyle,
): BuiltPreview {
  const style = styleFields(inputStyle);
  const pages = session.getState().pages;
  const targets: Target[] = [];
  const eligibility: Array<readonly [PageId, string, string?]> = [];
  const counts = {
    preservedCount: 0,
    noOpCount: 0,
    protectedPageCount: 0,
    protectedFormatCount: 0,
    unsupportedSourceCount: 0,
    unsupportedContainerCount: 0,
  };

  for (const page of Object.values(pages)) {
    if (isEffectivelyTrashed(pages, page.id)) {
      eligibility.push([page.id, 'trashed']);
      continue;
    }
    const isPhysicalContainer = page.kind === 'journal' || page.kind === 'templates';
    if (page.kind !== 'page' && !isPhysicalContainer) continue;
    if (isProtectedPage(session, page)) {
      counts.protectedPageCount += 1;
      eligibility.push([page.id, 'protected-page']);
      continue;
    }
    if (!session.hasWritableNoteStyleSource(page.id)) {
      if (isPhysicalContainer) {
        counts.unsupportedContainerCount += 1;
        eligibility.push([page.id, 'unsupported-container']);
      } else {
        counts.unsupportedSourceCount += 1;
        eligibility.push([page.id, 'unsupported-source']);
      }
      continue;
    }

    const snapshot = session.readNoteStyle(page.id);
    if (!snapshot.ok) {
      counts.protectedPageCount += 1;
      eligibility.push([page.id, 'unreadable-style']);
      continue;
    }

    const key = noteStyleKey(page.extra);
    const hasStyleKey = key !== undefined;
    const rawStyle = key === undefined ? undefined : page.extra[key];
    if (mode === 'preserve' && hasStyleKey) {
      counts.preservedCount += 1;
      eligibility.push([page.id, 'preserved', snapshot.value.revision]);
      continue;
    }
    if (mode === 'overwrite' && hasStyleKey) {
      if (!hasExactStoredStyle(rawStyle)) {
        if (!isRecord(rawStyle)) {
          counts.protectedFormatCount += 1;
          eligibility.push([page.id, 'protected-format', snapshot.value.revision]);
          continue;
        }
      }
      if (hasExactStoredStyle(rawStyle) && sameStyle(rawStyle, style)) {
        counts.noOpCount += 1;
        eligibility.push([page.id, 'no-op', snapshot.value.revision]);
        continue;
      }
    }

    if (!session.canWriteNoteStyleSource(page.id, style)) {
      counts.protectedFormatCount += 1;
      eligibility.push([page.id, 'protected-format', snapshot.value.revision]);
      continue;
    }

    targets.push({
      id: page.id,
      revision: snapshot.value.revision,
      title: displayTitle(page),
      order: targets.length + 1,
    });
    eligibility.push([page.id, 'candidate', snapshot.value.revision]);
  }

  const summary = Object.freeze({
    mode,
    candidateCount: targets.length,
    titles: Object.freeze(targets.slice(0, 4).map(({ title }) => title)),
    ...counts,
  });
  return {
    targets: Object.freeze(targets),
    summary,
    eligibilityKey: JSON.stringify(eligibility),
    style,
  };
}

export class NoteStyleBatchService {
  private receipt: UndoReceipt | null = null;
  private active: Execution | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly runtime: Runtime;
  private availability = false;
  private observedSession: WorkspaceSession | null = null;
  private observedCleanup: Array<() => void> = [];

  constructor(runtime: Runtime = defaultRuntime) {
    this.runtime = runtime;
    runtime.subscribeWorkspace(() => this.scopeChanged());
    runtime.subscribePreferences(() => this.preferencesChanged());
    this.refreshAvailability();
  }

  createPreview(mode: NoteStyleBatchMode): NoteStyleBatchPreview | null {
    const scope = makeScope(this.runtime);
    if (!scope) return null;
    try {
      const style = this.runtime.getDefaultStyle();
      if (!isValidNoteStyle(style)) return null;
      const built = buildPreview(scope.session, mode, style);
      const preview = Object.freeze({ summary: built.summary });
      previewLeases.set(preview, {
        scope,
        built,
        styleKey: styleKey(style),
        consumed: false,
      });
      return preview;
    } catch {
      return null;
    }
  }

  async confirm(preview: NoteStyleBatchPreview): Promise<NoteStyleBatchConfirmationResult> {
    const lease = previewLeases.get(preview);
    if (!lease || lease.consumed) return freezeConfirmation([], true, true);
    lease.consumed = true;

    const scope = makeScope(this.runtime);
    if (
      !sameScope(lease.scope, scope) ||
      !scope ||
      this.active ||
      styleKey(this.runtime.getDefaultStyle()) !== lease.styleKey ||
      !canMutate(lease.scope.session)
    )
      return freezeConfirmation(unattempted(lease.built.targets), true, true);

    let current: BuiltPreview;
    try {
      current = buildPreview(scope.session, lease.built.summary.mode, this.runtime.getDefaultStyle());
    } catch {
      return freezeConfirmation(unattempted(lease.built.targets), true, true);
    }
    if (
      current.eligibilityKey !== lease.built.eligibilityKey ||
      current.summary.candidateCount !== lease.built.summary.candidateCount
    )
      return freezeConfirmation(unattempted(lease.built.targets), true, false);

    const execution = this.beginExecution(scope, lease.styleKey);
    this.active = execution;
    this.refreshAvailability();
    const outcomes: NoteStyleBatchOutcome[] = lease.built.targets.map((target) => ({
      title: target.title,
      order: target.order,
      status: 'unattempted',
    }));
    const writes: ReceiptItem[] = [];

    try {
      for (let index = 0; index < lease.built.targets.length; index++) {
        const target = lease.built.targets[index]!;
        if (!this.executionIsCurrent(execution, lease.styleKey)) break;

        const currentStyle = scope.session.readNoteStyle(target.id);
        if (!currentStyle.ok || currentStyle.value.revision !== target.revision) {
          if (!this.executionIsCurrent(execution, lease.styleKey)) break;
          outcomes[index] = { title: target.title, order: target.order, status: 'refused' };
          break;
        }

        const authorization = this.hostAuthorization(execution, lease.styleKey, target.id, target.revision, () =>
          scope.session.canWriteNoteStyleSource(target.id, lease.built.style),
        );
        const result = await scope.session.setNoteStyleWithRestoreContext({
          pageId: target.id,
          style: lease.built.style,
          expectedRevision: target.revision,
          hostAuthorization: authorization,
        });
        if (result.ok) {
          outcomes[index] = { title: target.title, order: target.order, status: 'confirmed' };
          if (result.op === 'write' && result.restoreContext) {
            writes.push({
              id: target.id,
              title: target.title,
              order: target.order,
              appliedStyle: lease.built.style,
              restoreContext: result.restoreContext,
            });
          }
        } else {
          if (!authorization.hasStartedWrite() && !this.executionIsCurrent(execution, lease.styleKey)) break;
          outcomes[index] = { title: target.title, order: target.order, status: 'refused' };
          break;
        }
      }
    } finally {
      this.endExecution(execution);
      if (writes.length > 0) this.receipt = { scope, writes: Object.freeze(writes) };
      this.refreshAvailability(true);
    }

    return freezeConfirmation(
      outcomes,
      false,
      execution.invalid || outcomes.some((outcome) => outcome.status === 'unattempted'),
    );
  }

  getUndoAvailable = (): boolean => this.availability;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async undoLast(): Promise<NoteStyleBatchUndoResult | null> {
    const receipt = this.receipt;
    if (!receipt) return null;
    const scope = makeScope(this.runtime);
    if (!sameScope(receipt.scope, scope)) {
      this.receipt = null;
      this.refreshAvailability(true);
      return null;
    }
    if (!scope || this.active || !canMutate(scope.session)) {
      return freezeUndo([], true);
    }

    this.receipt = null;
    const execution = this.beginExecution(scope, '');
    this.active = execution;
    this.refreshAvailability();
    const outcomes: NoteStyleBatchUndoOutcome[] = receipt.writes.map((item) => ({
      title: item.title,
      order: item.order,
      status: 'unattempted',
    }));

    try {
      for (let index = 0; index < receipt.writes.length; index++) {
        const item = receipt.writes[index]!;
        if (!this.executionIsCurrent(execution, '')) break;
        const page = scope.session.getState().pages[item.id];
        if (
          !page ||
          (page.kind !== 'page' && page.kind !== 'journal' && page.kind !== 'templates') ||
          !scope.session.hasWritableNoteStyleSource(item.id) ||
          isEffectivelyTrashed(scope.session.getState().pages, item.id) ||
          isProtectedPage(scope.session, page)
        ) {
          outcomes[index] = { title: item.title, order: item.order, status: 'skipped' };
          continue;
        }
        const current = scope.session.readNoteStyle(item.id);
        const key = noteStyleKey(page.extra);
        const rawStyle = key === undefined ? undefined : page.extra[key];
        if (!current.ok || !matchesAppliedNoteStyleValues(rawStyle, item.appliedStyle)) {
          outcomes[index] = { title: item.title, order: item.order, status: 'skipped' };
          continue;
        }
        const authorization = this.hostAuthorization(execution, '', item.id, current.value.revision, () =>
          scope.session.canWriteNoteStyleSource(item.id, item.appliedStyle),
        );
        const restored = item.restoreContext.kind === 'explicit'
          ? await scope.session.restoreExplicitNoteStyle({
              pageId: item.id,
              appliedStyle: item.appliedStyle,
              context: item.restoreContext.context,
              expectedRevision: current.value.revision,
              hostAuthorization: authorization,
            })
          : await scope.session.restoreInheritedNoteStyle({
              pageId: item.id,
              appliedStyle: item.appliedStyle,
              context: item.restoreContext.context,
              expectedRevision: current.value.revision,
              hostAuthorization: authorization,
            });
        if (!restored.ok && !authorization.hasStartedWrite() && !this.executionIsCurrent(execution, '')) break;
        if (!restored.ok && ['stale-revision', 'page-not-found', 'inaccessible', 'unsupported', 'trashed'].includes(restored.code)) {
          outcomes[index] = { title: item.title, order: item.order, status: 'skipped' };
          continue;
        }
        outcomes[index] = {
          title: item.title,
          order: item.order,
          status: restored.ok ? 'restored' : 'refused',
        };
        if (!restored.ok) break;
      }
    } finally {
      this.endExecution(execution);
      this.refreshAvailability(true);
    }

    return freezeUndo(
      outcomes,
      execution.invalid || outcomes.some((outcome) => outcome.status === 'unattempted'),
    );
  }

  private beginExecution(scope: Scope, expectedStyleKey: string): Execution {
    const execution: Execution = { scope, invalid: false, cleanup: [] };
    const invalidateIfUnavailable = () => {
      if (scope.session.isClosed || scope.session.isMutationFenced) execution.invalid = true;
    };
    const track = (subscribe: (listener: () => void) => () => void, listener: () => void) => {
      try {
        execution.cleanup.push(subscribe(listener));
      } catch {
        execution.invalid = true;
      }
    };
    invalidateIfUnavailable();
    track((listener) => scope.session.subscribeMutationFence(listener), invalidateIfUnavailable);
    track(
      (listener) => scope.session.onClose(listener),
      () => {
        execution.invalid = true;
      },
    );
    track(this.runtime.subscribeWorkspace, () => {
      if (!sameScope(scope, makeScope(this.runtime))) execution.invalid = true;
    });
    if (expectedStyleKey) {
      track(this.runtime.subscribePreferences, () => {
        try {
          if (styleKey(this.runtime.getDefaultStyle()) !== expectedStyleKey) execution.invalid = true;
        } catch {
          execution.invalid = true;
        }
      });
    }
    invalidateIfUnavailable();
    if (!sameScope(scope, makeScope(this.runtime))) execution.invalid = true;
    return execution;
  }

  private executionIsCurrent(execution: Execution, expectedStyleKey: string): boolean {
    if (execution.invalid || !sameScope(execution.scope, makeScope(this.runtime))) return false;
    if (!canMutate(execution.scope.session)) return false;
    if (expectedStyleKey) {
      try {
        if (styleKey(this.runtime.getDefaultStyle()) !== expectedStyleKey) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private hostAuthorization(
    execution: Execution,
    expectedStyleKey: string,
    pageId: PageId,
    expectedRevision: string,
    isEligible: () => boolean,
  ): NoteStyleHostAuthorization & { hasStartedWrite(): boolean } {
    let startedWrite = false;
    const current = () => {
      if (!this.executionIsCurrent(execution, expectedStyleKey)) return false;
      try {
        const snapshot = execution.scope.session.readNoteStyle(pageId);
        return snapshot.ok && snapshot.value.revision === expectedRevision && isEligible();
      } catch {
        return false;
      }
    };
    return {
      isCurrent: current,
      onWriteStarted: () => {
        if (!current()) throw new Error('The note-style operation is no longer authorized.');
        startedWrite = true;
      },
      hasStartedWrite: () => startedWrite,
    };
  }

  private endExecution(execution: Execution): void {
    for (const cleanup of execution.cleanup.splice(0)) {
      try {
        cleanup();
      } catch {
        // Finish releasing every guard even if a session already removed one listener.
      }
    }
    if (this.active === execution) this.active = null;
  }

  private scopeChanged(): void {
    if (this.active && !sameScope(this.active.scope, makeScope(this.runtime))) this.active.invalid = true;
    this.refreshAvailability();
  }

  private preferencesChanged(): void {
    this.refreshAvailability();
  }

  private refreshAvailability(forceNotify = false): void {
    const scope = makeScope(this.runtime);
    if (this.receipt && !sameScope(this.receipt.scope, scope)) {
      this.receipt = null;
      this.bindObservedSession(null);
    } else if (this.receipt) {
      this.bindObservedSession(this.receipt.scope.session);
    } else {
      this.bindObservedSession(null);
    }

    const next = Boolean(
      this.receipt &&
      sameScope(this.receipt.scope, scope) &&
      !this.active &&
      scope &&
      canMutate(scope.session),
    );
    const changed = next !== this.availability;
    this.availability = next;
    if (forceNotify || changed) this.emit();
  }

  private bindObservedSession(session: WorkspaceSession | null): void {
    if (this.observedSession === session) return;
    for (const cleanup of this.observedCleanup.splice(0)) {
      try {
        cleanup();
      } catch {
        // Session changes should not retain stale listeners.
      }
    }
    this.observedSession = session;
    if (!session) return;
    this.observedCleanup.push(session.subscribe(() => this.refreshAvailability()));
    this.observedCleanup.push(session.queue.subscribe(() => this.refreshAvailability()));
    this.observedCleanup.push(session.subscribeMutationFence(() => this.refreshAvailability()));
    this.observedCleanup.push(session.onClose(() => this.refreshAvailability(true)));
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // UI observers cannot interrupt an in-flight write or receipt transition.
      }
    }
  }
}

function unattempted(targets: readonly Target[]): NoteStyleBatchOutcome[] {
  return targets.map((target) => ({ title: target.title, order: target.order, status: 'unattempted' }));
}

function freezeConfirmation(
  outcomes: readonly NoteStyleBatchOutcome[],
  stale: boolean,
  blocked: boolean,
): NoteStyleBatchConfirmationResult {
  const frozen = Object.freeze(outcomes.map((outcome) => Object.freeze(outcome)));
  return Object.freeze({
    stale,
    blocked,
    outcomes: frozen,
    confirmedCount: frozen.filter((outcome) => outcome.status === 'confirmed').length,
    refusedCount: frozen.filter((outcome) => outcome.status === 'refused').length,
    unattemptedCount: frozen.filter((outcome) => outcome.status === 'unattempted').length,
  });
}

function freezeUndo(
  outcomes: readonly NoteStyleBatchUndoOutcome[],
  blocked: boolean,
): NoteStyleBatchUndoResult {
  const frozen = Object.freeze(outcomes.map((outcome) => Object.freeze(outcome)));
  return Object.freeze({
    blocked,
    outcomes: frozen,
    restoredCount: frozen.filter((outcome) => outcome.status === 'restored').length,
    skippedCount: frozen.filter((outcome) => outcome.status === 'skipped').length,
    refusedCount: frozen.filter((outcome) => outcome.status === 'refused').length,
    unattemptedCount: frozen.filter((outcome) => outcome.status === 'unattempted').length,
  });
}

export const noteStyleBatch = new NoteStyleBatchService();
