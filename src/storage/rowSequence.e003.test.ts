import { describe, expect, it } from 'vitest';
import type { Command } from '../core/commands';
import { bindFormulaReferences } from '../core/formulaBindings';
import type { DatabaseDef, PropDef, PropValue } from '../core/model';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { readPageText } from '../core/vault/pageFile';
import { planDuplicateRows, planUndoRowOperation } from '../core/rowOperations';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let sequence = 0;
const repositoryId = () => `row-sequence-repo-${++sequence}`;

class TrackingMemoryVault extends MemoryVault {
  readonly batches: VaultOp[][] = [];

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    this.batches.push(operations.slice());
    return super.apply(operations);
  }
}

class FailingMemoryVault extends TrackingMemoryVault {
  failPath: string | null = null;
  permanentFailPath: string | null = null;
  failuresRemaining = 0;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const targetPath = this.permanentFailPath ?? this.failPath;
    const index = targetPath
      ? operations.findIndex((operation) => operation.op === 'write' && operation.path === targetPath)
      : -1;
    if (index < 0 || (!this.permanentFailPath && this.failuresRemaining <= 0)) return super.apply(operations);
    this.batches.push(operations.slice());
    if (!this.permanentFailPath) this.failuresRemaining--;
    const completed = index > 0 ? await super.apply(operations.slice(0, index)) : [];
    return [...completed, { ok: false, code: 'error', message: 'injected sequence write failure' }];
  }
}

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
  if (!opened.ok) throw new Error(opened.error);
  return opened.value;
}

function database(): DatabaseDef {
  const score: PropDef = {
    id: 'score',
    name: 'Score',
    type: 'number',
    options: [],
    fillMode: 'default',
    defaultSequence: { start: 1, increment: 2 },
    step: 0.25,
  };
  const source: DatabaseDef = { properties: [score], views: [] };
  const formula = 'thisRow.Score + 10';
  const bindings = bindFormulaReferences(formula, 'records', [
    { id: 'records', title: 'Records', kind: 'database', database: source },
  ]);
  return {
    properties: [
      score,
      {
        id: 'derived',
        name: 'Derived',
        type: 'number',
        options: [],
        fillMode: 'default',
        defaultFormula: formula,
        defaultFormulaBindings: bindings,
      },
      { id: 'label', name: 'Label', type: 'text', options: [] },
    ],
    views: [],
  };
}

async function createDatabase(session: WorkspaceSession): Promise<void> {
  const created = session.execute({
    type: 'page.create',
    id: 'records',
    parentId: null,
    now: 1,
    title: 'Records',
    kind: 'database',
    database: database(),
  });
  if (!created.ok) throw new Error(created.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The database did not save.');
}

function command(id: string, title: string, properties?: Record<string, PropValue>): Extract<Command, { type: 'page.create' }> {
  return {
    type: 'page.create',
    id,
    parentId: 'records',
    now: 10,
    title,
    ...(properties ? { properties } : {}),
  };
}

function sequenceNext(vault: MemoryVault): number | undefined {
  const text = vault.text('Records.md');
  if (!text) return undefined;
  return readPageText(text).database?.properties.find((property) => property.id === 'score')?.sequenceNext;
}

describe('numeric row sequence reservation (#390)', () => {
  it('serializes concurrent creates, evaluates formula defaults from the reserved number, and keeps format step separate', async () => {
    const vault = new TrackingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      vault.batches.length = 0;

      const [first, second] = await Promise.all([
        session.createSequencedDatabaseRow(command('row-one', 'One')),
        session.createSequencedDatabaseRow(command('row-two', 'Two')),
      ]);
      expect(first).toEqual({ ok: true, value: 'row-one' });
      expect(second).toEqual({ ok: true, value: 'row-two' });
      expect(session.getState().pages['row-one']?.properties).toMatchObject({ score: 1, derived: 11 });
      expect(session.getState().pages['row-two']?.properties).toMatchObject({ score: 3, derived: 13 });
      expect(sequenceNext(vault)).toBe(5);

      const parentBatch = vault.batches.findIndex((batch) =>
        batch.some((operation) => operation.op === 'write' && operation.path === 'Records.md'),
      );
      const childBatch = vault.batches.findIndex((batch) =>
        batch.some((operation) => operation.op === 'write' && operation.path.startsWith('Records/')),
      );
      expect(parentBatch).toBeGreaterThanOrEqual(0);
      expect(childBatch).toBeGreaterThan(parentBatch);
      expect(vault.batches[parentBatch]?.filter((operation) => operation.op === 'write').map((operation) => operation.path))
        .toEqual(['Records.md']);

      vault.batches.length = 0;
      const third = await session.createSequencedDatabaseRow(command('row-three', 'Three'));
      expect(third).toEqual({ ok: true, value: 'row-three' });
      const writes = vault.batches.flat().filter((operation) => operation.op === 'write').map((operation) => operation.path);
      expect(writes).toContain('Records.md');
      expect(writes).toContain('Records/Three.md');
      expect(writes).not.toContain('Records/One.md');
      expect(writes).not.toContain('Records/Two.md');

      const direct = session.execute(command('bypass', 'Bypass'));
      expect(direct).toMatchObject({ ok: false });
      if (!direct.ok) expect(direct.error).toMatch(/database row creation flow/i);
      expect(session.getState().pages.bypass).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('allows explicit values when the next automatic value is invalid or exhausted', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    try {
      const sequence = database();
      const score = sequence.properties[0]!;
      sequence.properties = [{ ...score, max: 2, sequenceNext: 3 }];
      const created = session.execute({
        type: 'page.create',
        id: 'records',
        parentId: null,
        now: 1,
        title: 'Records',
        kind: 'database',
        database: sequence,
      });
      expect(created.ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const beforeExplicit = vault.text('Records.md');

      const zero = await session.createSequencedDatabaseRow(command('row-zero', 'Zero', { score: 0 }));
      expect(zero).toEqual({ ok: true, value: 'row-zero' });
      expect(session.getState().pages['row-zero']?.properties.score).toBe(0);
      expect(vault.text('Records.md')).toBe(beforeExplicit);

      const current = session.getState().pages.records!.database!;
      const exhausted = {
        ...current,
        properties: current.properties.map((property) =>
          property.id === 'score' ? { ...property, max: undefined, sequenceNext: Number.MAX_VALUE } : property,
        ),
      };
      expect(session.execute({ type: 'database.set', id: 'records', database: exhausted, now: 2 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const beforeNull = vault.text('Records.md');

      const nullValue = await session.createSequencedDatabaseRow(command('row-null', 'Null', { score: null }));
      expect(nullValue).toEqual({ ok: true, value: 'row-null' });
      expect(session.getState().pages['row-null']?.properties.score).toBeNull();
      expect(vault.text('Records.md')).toBe(beforeNull);

      const automatic = await session.createSequencedDatabaseRow(command('row-exhausted', 'Exhausted'));
      expect(automatic.ok).toBe(false);
      expect(session.getState().pages['row-exhausted']).toBeUndefined();
      expect(vault.text('Records/Exhausted.md')).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('honors explicit values, skips numbers already used in the trash, and never rewinds on schema undo', async () => {
    const vault = new MemoryVault();
    const first = await open(vault);
    try {
      await createDatabase(first);
      const explicit = await first.createSequencedDatabaseRow(command('row-explicit', 'Explicit', { score: 1 }));
      expect(explicit).toEqual({ ok: true, value: 'row-explicit' });
      expect(first.getState().pages['row-explicit']?.properties).toMatchObject({ score: 1, derived: 11 });
      expect(sequenceNext(vault)).toBe(3);

      const trashed = first.execute({ type: 'page.trash', id: 'row-explicit', now: 11 });
      expect(trashed.ok).toBe(true);
      expect(await first.flush()).toBe(true);
    } finally {
      await first.close();
    }

    const saved = vault.text('Records.md');
    if (!saved) throw new Error('The database page was not saved.');
    vault.files.set('Records.md', saved.replace('sequenceNext: 3', 'sequenceNext: 1'));

    const reopened = await open(vault);
    try {
      const newRow = await reopened.createSequencedDatabaseRow(command('row-after-trash', 'After trash'));
      expect(newRow).toEqual({ ok: true, value: 'row-after-trash' });
      expect(reopened.getState().pages['row-after-trash']?.properties).toMatchObject({ score: 3, derived: 13 });
      expect(sequenceNext(vault)).toBe(5);

      const current = reopened.getState().pages.records!.database!;
      const rewound = {
        ...current,
        properties: current.properties.map((property) =>
          property.id === 'score' ? { ...property, sequenceNext: 1 } : property,
        ),
      };
      expect(reopened.execute({ type: 'database.set', id: 'records', database: rewound, now: 12 }).ok).toBe(true);
      expect(reopened.getState().pages.records?.database?.properties.find((property) => property.id === 'score')?.sequenceNext)
        .toBe(5);
    } finally {
      await reopened.close();
    }
  });

  it('opens a historical sequence definition without fillMode and reserves its first value', async () => {
    const vault = new MemoryVault({
      'Legacy Records.md': [
        '---',
        'kind: database',
        'database:',
        '  properties:',
        '    - id: score',
        '      name: Score',
        '      type: number',
        '      defaultSequence: { start: 10, increment: 4 }',
        '      sequenceNext: 10',
        '  views: []',
        '---',
        '# Legacy Records',
        '',
      ].join('\n'),
    });
    const session = await open(vault);
    try {
      const parent = Object.values(session.getState().pages).find(
        (page) => page.kind === 'database' && page.title === 'Legacy Records',
      );
      expect(parent?.database?.properties[0]?.fillMode).toBe('default');
      if (!parent) throw new Error('The historical database was not loaded.');

      const created = await session.createSequencedDatabaseRow({
        ...command('legacy-row', 'Legacy row'),
        parentId: parent.id,
      });
      expect(created).toEqual({ ok: true, value: 'legacy-row' });
      expect(session.getState().pages['legacy-row']?.properties.score).toBe(10);
      expect(readPageText(vault.text('Legacy Records.md')!).database?.properties[0]?.sequenceNext).toBe(14);
    } finally {
      await session.close();
    }
  });

  it('preflights invalid formula defaults before saving the reservation', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    try {
      const invalid = database();
      invalid.properties[1] = { ...invalid.properties[1]!, defaultFormula: 'NotAFunction(' };
      const created = session.execute({
        type: 'page.create',
        id: 'records',
        parentId: null,
        now: 1,
        title: 'Records',
        kind: 'database',
        database: invalid,
      });
      expect(created.ok).toBe(true);
      expect(await session.flush()).toBe(true);
      const before = vault.text('Records.md');
      const result = await session.createSequencedDatabaseRow(command('invalid-row', 'Invalid'));
      expect(result.ok).toBe(false);
      expect(session.getState().pages['invalid-row']).toBeUndefined();
      expect(vault.text('Records.md')).toBe(before);
      expect(vault.text('Records/Invalid.md')).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('recovers a failure before the schema write without creating a child or reusing the attempted number', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      vault.failPath = 'Records.md';
      vault.failuresRemaining = 1;
      const firstAttempt = await session.createSequencedDatabaseRow(command('row-retry', 'Retry'));
      expect(firstAttempt.ok).toBe(false);
      expect(session.getState().pages['row-retry']).toBeUndefined();
      expect(vault.text('Records/Retry.md')).toBeUndefined();

      const retried = await session.createSequencedDatabaseRow(command('row-retry', 'Retry'));
      expect(retried).toEqual({ ok: true, value: 'row-retry' });
      expect(session.getState().pages['row-retry']?.properties).toMatchObject({ score: 3, derived: 13 });
      expect(sequenceNext(vault)).toBe(5);
      expect(vault.text('Records/Retry.md')).toBeDefined();
    } finally {
      await session.close();
    }

    const reopened = await open(vault);
    try {
      const next = await reopened.createSequencedDatabaseRow(command('row-next', 'Next'));
      expect(next).toEqual({ ok: true, value: 'row-next' });
      expect(reopened.getState().pages['row-next']?.properties.score).toBe(5);
    } finally {
      await reopened.close();
    }
  });

  it('retries the same row after a child write failure and does not mistake a different create for a replay', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      vault.failPath = 'Records/First.md';
      vault.failuresRemaining = 1;
      const firstAttempt = await session.createSequencedDatabaseRow(command('row-first', 'First'));
      expect(firstAttempt.ok).toBe(false);
      expect(sequenceNext(vault)).toBe(3);
      expect(vault.text('Records/First.md')).toBeUndefined();

      const retried = await session.createSequencedDatabaseRow(command('row-first', 'First'));
      expect(retried).toEqual({ ok: true, value: 'row-first' });
      expect(session.getState().pages['row-first']?.properties.score).toBe(1);
      expect(vault.text('Records/First.md')).toBeDefined();

      const second = await session.createSequencedDatabaseRow(command('row-second', 'Second'));
      expect(second).toEqual({ ok: true, value: 'row-second' });
      expect(session.getState().pages['row-second']?.properties.score).toBe(3);
    } finally {
      await session.close();
    }

    const reopened = await open(vault);
    try {
      const next = await reopened.createSequencedDatabaseRow(command('row-third', 'Third'));
      expect(next).toEqual({ ok: true, value: 'row-third' });
      expect(reopened.getState().pages['row-third']?.properties.score).toBe(5);
    } finally {
      await reopened.close();
    }
  });

  it('duplicates sequenced rows durably, replays exactly, undoes without rewinding, and survives reopening', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      const sourceRows: Array<[string, string, string]> = [
        ['row-one', 'One', 'first'],
        ['row-two', 'Two', 'second'],
      ];
      for (const [id, title, label] of sourceRows) {
        const created = await session.createSequencedDatabaseRow({
          type: 'page.create',
          id,
          parentId: 'records',
          now: 20,
          title,
          properties: { label },
          icon: '📌',
          tags: ['source'],
          extra: { provenance: { keep: true } },
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `${title} note` }] }] },
        });
        expect(created.ok).toBe(true);
      }

      const ids = ['copy-one', 'copy-two'];
      const planned = planDuplicateRows(
        session.getState(),
        'records',
        ['row-one', 'row-two'],
        () => ids.shift()!,
        30,
        'copy',
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const input = {
        plan: planned.value,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set<string>(),
      };
      const duplicated = await session.duplicateSequencedDatabaseRows(input);
      expect(duplicated.ok).toBe(true);
      if (!duplicated.ok) return;
      expect(duplicated.value.rowIds).toEqual(['copy-one', 'copy-two']);
      expect(session.getState().pages['copy-one']?.properties).toMatchObject({ score: 5, derived: 11, label: 'first' });
      expect(session.getState().pages['copy-two']?.properties).toMatchObject({ score: 7, derived: 13, label: 'second' });
      expect(session.getState().pages['copy-one']).toMatchObject({ icon: '📌', tags: ['source'], extra: { provenance: { keep: true } } });
      expect(session.getState().docs['copy-one']?.content?.[0]?.content?.[0]).toMatchObject({ text: 'One note' });
      expect(sequenceNext(vault)).toBe(9);

      const replay = await session.duplicateSequencedDatabaseRows(input);
      expect(replay).toEqual(duplicated);
      expect(sequenceNext(vault)).toBe(9);
      expect(Object.keys(session.getState().pages).filter((id) => id.startsWith('copy-'))).toHaveLength(2);

      const undo = planUndoRowOperation(session.getState(), duplicated.value, 40);
      expect(undo.ok).toBe(true);
      if (!undo.ok) return;
      expect(session.executeAll(undo.value).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(session.getState().pages['copy-one']?.trashedAt).not.toBeNull();
      expect(sequenceNext(vault)).toBe(9);
    } finally {
      await session.close();
    }

    const reopened = await open(vault);
    try {
      const next = await reopened.createSequencedDatabaseRow(command('row-after-undo', 'After undo'));
      expect(next).toEqual({ ok: true, value: 'row-after-undo' });
      expect(reopened.getState().pages['row-after-undo']?.properties.score).toBe(9);
      expect(sequenceNext(vault)).toBe(11);
    } finally {
      await reopened.close();
    }
  });

  it('serializes concurrent duplicate batches and sequenced creates without reusing numbers', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
      expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
      const makePlan = (ids: string[]) => {
        const remaining = [...ids];
        const planned = planDuplicateRows(
          session.getState(), 'records', ['row-one', 'row-two'], () => remaining.shift()!, 30, 'copy',
        );
        if (!planned.ok) throw new Error(planned.error);
        return planned.value;
      };
      const firstPlan = makePlan(['copy-a-one', 'copy-a-two']);
      const secondPlan = makePlan(['copy-b-one', 'copy-b-two']);
      const duplicate = (plan: ReturnType<typeof makePlan>) => session.duplicateSequencedDatabaseRows({
        plan,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set(),
      });
      const [first, second, created] = await Promise.all([
        duplicate(firstPlan),
        duplicate(secondPlan),
        session.createSequencedDatabaseRow(command('row-concurrent', 'Concurrent')),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(created).toEqual({ ok: true, value: 'row-concurrent' });
      expect([
        session.getState().pages['copy-a-one']?.properties.score,
        session.getState().pages['copy-a-two']?.properties.score,
        session.getState().pages['copy-b-one']?.properties.score,
        session.getState().pages['copy-b-two']?.properties.score,
        session.getState().pages['row-concurrent']?.properties.score,
      ]).toEqual([5, 7, 9, 11, 13]);
      expect(sequenceNext(vault)).toBe(15);
    } finally {
      await session.close();
    }
  });

  it('recovers an exact duplicate replay after a partial child write without reserving again', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
      expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
      const ids = ['copy-one', 'copy-two'];
      const planned = planDuplicateRows(
        session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const input = {
        plan: planned.value,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set<string>(),
      };
      vault.failPath = 'Records/Two copy.md';
      vault.failuresRemaining = 1;
      const failed = await session.duplicateSequencedDatabaseRows(input);
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error).toMatch(/retry this same operation/i);
      expect(session.getState().pages['copy-one']?.properties.score).toBe(5);
      expect(session.getState().pages['copy-two']?.properties.score).toBe(7);
      expect(sequenceNext(vault)).toBe(9);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-two');

      const retried = await session.duplicateSequencedDatabaseRows(input);
      expect(retried.ok).toBe(true);
      expect(sequenceNext(vault)).toBe(9);
      expect(vault.text('Records/One copy.md')).toBeDefined();
      expect(vault.text('Records/Two copy.md')).toBeDefined();
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
    } finally {
      await session.close();
    }
  });

  it('recovers a permanent partial clone across reopen without overwriting edits or reusing numbers', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
    const ids = ['copy-one', 'copy-two'];
    const planned = planDuplicateRows(
      session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      await session.close();
      return;
    }

    vault.batches.length = 0;
    vault.permanentFailPath = 'Records/Two copy.md';
    const failed = await session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds: ['row-one', 'row-two'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
    expect(failed.ok).toBe(false);
    expect(vault.text('Records/One copy.md')).toBeDefined();
    expect(vault.text('Records/Two copy.md')).toBeUndefined();
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-two');
    expect(sequenceNext(vault)).toBe(9);
    const reservationCall = vault.batches.findIndex((batch) =>
      batch.some((operation) => operation.op === 'write' && operation.path === 'Records.md'),
    );
    const journalCall = vault.batches.findIndex((batch) =>
      batch.some((operation) => operation.op === 'write' && operation.path === '.morrow/row-duplicate-recovery.json'),
    );
    const cloneCall = vault.batches.findIndex((batch) =>
      batch.some((operation) => operation.op === 'write' && operation.path === 'Records/One copy.md'),
    );
    expect(reservationCall).toBeGreaterThanOrEqual(0);
    expect(journalCall).toBeGreaterThan(reservationCall);
    expect(cloneCall).toBeGreaterThan(journalCall);
    expect(await session.close()).toBe(true);

    const blocked = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/journal remains|journal was preserved|recovery record/i);
    expect(vault.text('Records/One copy.md')).toBeDefined();
    expect(vault.text('Records/Two copy.md')).toBeUndefined();
    expect(sequenceNext(vault)).toBe(9);
    const pending = vault.text('.morrow/row-duplicate-recovery.json');
    expect(pending).toContain('copy-one');
    expect(pending).toContain('copy-two');
    expect(pending).toContain('Records/One copy.md');
    expect(pending).toContain('Records/Two copy.md');

    vault.permanentFailPath = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    const recovered = reopened.value;
    try {
      expect(recovered.getState().pages['copy-one']?.properties.score).toBe(5);
      expect(recovered.getState().pages['copy-two']?.properties.score).toBe(7);
      expect(sequenceNext(vault)).toBe(9);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
      expect(vault.paths().filter((path) => path === 'Records/One copy.md')).toHaveLength(1);
      expect(vault.paths().filter((path) => path === 'Records/Two copy.md')).toHaveLength(1);
    } finally {
      await recovered.close();
    }
  });

  it('restores selected row order when all clone files precede a failed workspace index write', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-zulu', 'Zulu'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-alpha', 'Alpha'))).ok).toBe(true);
    const ids = ['copy-zulu', 'copy-alpha'];
    const planned = planDuplicateRows(
      session.getState(), 'records', ['row-zulu', 'row-alpha'], () => ids.shift()!, 30, 'copy',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      await session.close();
      return;
    }

    vault.permanentFailPath = '.morrow/workspace.json';
    const failed = await session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds: ['row-zulu', 'row-alpha'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
    expect(failed.ok).toBe(false);
    expect(vault.text('Records/Zulu copy.md')).toBeDefined();
    expect(vault.text('Records/Alpha copy.md')).toBeDefined();
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-zulu');
    expect(await session.close()).toBe(true);

    const blocked = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(blocked.ok).toBe(false);
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-alpha');

    vault.permanentFailPath = null;
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    try {
      const rows = Object.values(reopened.value.getState().pages)
        .filter((row) => row.parentId === 'records')
        .sort((left, right) => left.order - right.order);
      expect(rows.map((row) => row.id)).toEqual(['row-zulu', 'row-alpha', 'copy-zulu', 'copy-alpha']);
      expect(rows.map((row) => row.properties.score)).toEqual([1, 3, 5, 7]);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
    } finally {
      await reopened.value.close();
    }
  });

  it('preserves a changed partial clone and its journal on reopen', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
    const ids = ['copy-one', 'copy-two'];
    const planned = planDuplicateRows(
      session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      await session.close();
      return;
    }
    vault.permanentFailPath = 'Records/Two copy.md';
    const failed = await session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds: ['row-one', 'row-two'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
    expect(failed.ok).toBe(false);
    expect(await session.close()).toBe(true);

    const edited = `${vault.text('Records/One copy.md')}\nexternal edit\n`;
    vault.external({ 'Records/One copy.md': edited });
    const blocked = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/edited after the interruption|changed/i);
    expect(vault.text('Records/One copy.md')).toBe(edited);
    expect(vault.text('Records/Two copy.md')).toBeUndefined();
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-one');
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-two');
    expect(sequenceNext(vault)).toBe(9);
  });

  it('abandons a journal number if another row acquired it before recovery', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
    const ids = ['copy-one', 'copy-two'];
    const planned = planDuplicateRows(
      session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      await session.close();
      return;
    }
    vault.permanentFailPath = 'Records/Two copy.md';
    const failed = await session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds: ['row-one', 'row-two'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
    expect(failed.ok).toBe(false);
    expect(await session.close()).toBe(true);

    vault.permanentFailPath = null;
    const externalRow = '---\nScore: 7\n---\n';
    vault.external({ 'Records/External.md': externalRow });
    const reopened = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    try {
      expect(reopened.value.getState().pages['copy-one']?.properties.score).toBe(5);
      expect(reopened.value.getState().pages['copy-two']?.properties.score).toBe(9);
      expect(Object.values(reopened.value.getState().pages).some((row) => row.title === 'External' && row.properties.score === 7)).toBe(true);
      expect(vault.text('Records/External.md')).toBe(externalRow);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
      expect(sequenceNext(vault)).toBe(11);
    } finally {
      await reopened.value.close();
    }
  });

  it('stops when a partial clone moved to a path outside the journal', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
    const ids = ['copy-one', 'copy-two'];
    const planned = planDuplicateRows(
      session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      await session.close();
      return;
    }
    vault.permanentFailPath = 'Records/Two copy.md';
    const failed = await session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds: ['row-one', 'row-two'],
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
    expect(failed.ok).toBe(false);
    expect(await session.close()).toBe(true);
    const moved = await vault.apply([{ op: 'rename', from: 'Records/One copy.md', to: 'Elsewhere/One copy.md' }]);
    expect(moved[0]?.ok).toBe(true);

    const blocked = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/moved|different id/i);
    expect(vault.text('Records/One copy.md')).toBeUndefined();
    expect(vault.text('Elsewhere/One copy.md')).toBeDefined();
    expect(vault.text('Records/Two copy.md')).toBeUndefined();
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-one');
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toContain('copy-two');
    expect(sequenceNext(vault)).toBe(9);
  });

  it('leaves a safe sequence gap if the process stops after reservation but before the journal', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
      expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
      const ids = ['copy-one', 'copy-two'];
      const planned = planDuplicateRows(
        session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      vault.batches.length = 0;
      vault.permanentFailPath = '.morrow/row-duplicate-recovery.json';
      const failed = await session.duplicateSequencedDatabaseRows({
        plan: planned.value,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set(),
      });
      expect(failed.ok).toBe(false);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBeUndefined();
      expect(vault.text('Records/One copy.md')).toBeUndefined();
      expect(vault.text('Records/Two copy.md')).toBeUndefined();
      expect(sequenceNext(vault)).toBe(9);

      const persistedReservation = vault.batches.findIndex((batch) =>
        batch.some((operation) => operation.op === 'write' && operation.path === 'Records.md'),
      );
      const attemptedJournal = vault.batches.findIndex((batch) =>
        batch.some((operation) => operation.op === 'write' && operation.path === '.morrow/row-duplicate-recovery.json'),
      );
      expect(persistedReservation).toBeGreaterThanOrEqual(0);
      expect(attemptedJournal).toBeGreaterThan(persistedReservation);

      vault.permanentFailPath = null;
      const retried = await session.duplicateSequencedDatabaseRows({
        plan: planned.value,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set(),
      });
      expect(retried.ok).toBe(true);
      expect(session.getState().pages['copy-one']?.properties.score).toBe(9);
      expect(session.getState().pages['copy-two']?.properties.score).toBe(11);
      expect(sequenceNext(vault)).toBe(13);
    } finally {
      await session.close();
    }
  });

  it('revalidates source permission after reserving and never reuses the abandoned values', async () => {
    const vault = new MemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
      expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
      const ids = ['copy-one', 'copy-two'];
      const planned = planDuplicateRows(
        session.getState(), 'records', ['row-one', 'row-two'], () => ids.shift()!, 30, 'copy',
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      let validations = 0;
      const input = {
        plan: planned.value,
        sourceRowIds: ['row-one', 'row-two'],
        copySuffix: 'copy',
        protectedIds: new Set<string>(),
        validateBeforeStage: async () => ++validations === 2 ? 'The source rows became protected.' : null,
      };
      const refused = await session.duplicateSequencedDatabaseRows(input);
      expect(refused).toEqual({ ok: false, error: 'The source rows became protected.' });
      expect(session.getState().pages['copy-one']).toBeUndefined();
      expect(session.getState().pages['copy-two']).toBeUndefined();
      expect(sequenceNext(vault)).toBe(9);

      const retried = await session.duplicateSequencedDatabaseRows({ ...input, validateBeforeStage: undefined });
      expect(retried.ok).toBe(true);
      expect(session.getState().pages['copy-one']?.properties.score).toBe(9);
      expect(session.getState().pages['copy-two']?.properties.score).toBe(11);
      expect(sequenceNext(vault)).toBe(13);
    } finally {
      await session.close();
    }
  });

  it('finishes a pending A before creating distinct request B after a local retry', async () => {
    const vault = new FailingMemoryVault();
    const session = await open(vault);
    try {
      await createDatabase(session);
      vault.failPath = 'Records/First.md';
      vault.failuresRemaining = 1;
      expect((await session.createSequencedDatabaseRow(command('row-a', 'First'))).ok).toBe(false);

      const second = await session.createSequencedDatabaseRow(command('row-b', 'Second'));
      expect(second).toEqual({ ok: true, value: 'row-b' });
      expect(session.getState().pages['row-a']?.properties.score).toBe(1);
      expect(session.getState().pages['row-b']?.properties.score).toBe(3);
      expect(vault.text('Records/First.md')).toBeDefined();
      expect(vault.text('Records/Second.md')).toBeDefined();
    } finally {
      await session.close();
    }
  });
});

describe('durable duplicate recovery consistency probes (#432)', () => {
  const sourceRowIds = ['row-one', 'row-two'];

  async function fixture(vault: FailingMemoryVault): Promise<WorkspaceSession> {
    const session = await open(vault);
    await createDatabase(session);
    expect((await session.createSequencedDatabaseRow(command('row-one', 'One'))).ok).toBe(true);
    expect((await session.createSequencedDatabaseRow(command('row-two', 'Two'))).ok).toBe(true);
    return session;
  }

  async function duplicateRows(session: WorkspaceSession, rowIds: string[]) {
    const ids = [...rowIds];
    const planned = planDuplicateRows(session.getState(), 'records', sourceRowIds, () => ids.shift()!, 30, 'copy');
    if (!planned.ok) throw new Error(planned.error);
    return session.duplicateSequencedDatabaseRows({
      plan: planned.value,
      sourceRowIds,
      copySuffix: 'copy',
      protectedIds: new Set(),
    });
  }

  it('does not classify an earlier valid copy as a moved pending row after a partial write and reopen', async () => {
    const vault = new FailingMemoryVault();
    const session = await fixture(vault);
    try {
      expect((await duplicateRows(session, ['old-one', 'old-two'])).ok).toBe(true);
      const priorCopy = vault.text(session.pathOf('old-two')!)!;
      vault.permanentFailPath = 'Records/Two copy 2.md';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      expect(await session.close()).toBe(true);
      vault.permanentFailPath = null;

      const reopened = await open(vault);
      try {
        expect(reopened.getState().pages['new-two']?.properties.score).toBe(11);
        expect(vault.text(reopened.pathOf('old-two')!)).toBe(priorCopy);
        expect(vault.text('Records/Two copy 2.md')).toBeDefined();
      } finally {
        await reopened.close();
      }
    } finally {
      if (!session.isClosed) await session.close();
    }
  });

  it('restores the floor from every receipt before clearing an all-clones-present journal', async () => {
    const vault = new FailingMemoryVault();
    const session = await fixture(vault);
    try {
      vault.permanentFailPath = '.morrow/workspace.json';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) await session.close();
    }
    vault.permanentFailPath = null;
    const saved = vault.text('Records.md')!;
    vault.external({ 'Records.md': saved.replace('sequenceNext: 9', 'sequenceNext: 5') });
    expect(sequenceNext(vault)).toBe(5);

    const reopened = await open(vault);
    try {
      expect(reopened.getState().pages['new-two']?.properties.score).toBe(7);
      expect(sequenceNext(vault)).toBe(9);
      expect(reopened.execute({ type: 'page.trash', id: 'new-two', now: 50 }).ok).toBe(true);
      expect(reopened.execute({ type: 'page.trash', id: 'new-one', now: 50 }).ok).toBe(true);
      expect(reopened.execute({ type: 'page.deleteForever', id: 'new-two' }).ok).toBe(true);
      expect(reopened.execute({ type: 'page.deleteForever', id: 'new-one' }).ok).toBe(true);
      expect(await reopened.flush()).toBe(true);
      expect((await reopened.createSequencedDatabaseRow(command('future', 'Future'))).ok).toBe(true);
      expect(reopened.getState().pages.future?.properties.score).toBe(9);
    } finally {
      await reopened.close();
    }
  });

  it('revalidates source identity after the durable journal write before staging any copy', async () => {
    class JournalRaceVault extends FailingMemoryVault {
      onJournal: (() => void) | null = null;

      override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
        const result = await super.apply(operations);
        if (operations.some((operation) =>
          operation.op === 'write' && operation.path === '.morrow/row-duplicate-recovery.json',
        )) {
          const callback = this.onJournal;
          this.onJournal = null;
          callback?.();
        }
        return result;
      }
    }

    const vault = new JournalRaceVault();
    const session = await fixture(vault);
    try {
      vault.onJournal = () => {
        expect(session.execute({ type: 'page.trash', id: 'row-two', now: 40 }).ok).toBe(true);
      };
      const outcome = await duplicateRows(session, ['new-one', 'new-two']);
      expect(session.getState().pages['row-two']?.trashedAt).toBe(40);
      expect(outcome.ok).toBe(false);
      expect(session.getState().pages['new-one']).toBeUndefined();
      expect(session.getState().pages['new-two']).toBeUndefined();
      expect(vault.text('Records/Two copy.md')).toBeUndefined();
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
      expect(sequenceNext(vault)).toBe(9);
    } finally {
      await session.close();
    }
  });

  it('retains the highest receipt when the lower-receipt clone is missing and the index is lowered', async () => {
    const vault = new FailingMemoryVault();
    const session = await fixture(vault);
    try {
      vault.permanentFailPath = '.morrow/workspace.json';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) await session.close();
    }

    vault.permanentFailPath = null;
    const sourceOne = vault.text('Records/One.md');
    const sourceTwo = vault.text('Records/Two.md');
    expect(sourceOne).toBeDefined();
    expect(sourceTwo).toBeDefined();
    expect(vault.text('Records/One copy.md')).toBeDefined();
    expect(vault.text('Records/Two copy.md')).toBeDefined();
    const databaseText = vault.text('Records.md')!;
    vault.files.delete('Records/One copy.md');
    vault.external({ 'Records.md': databaseText.replace('sequenceNext: 9', 'sequenceNext: 5') });

    const reopened = await open(vault);
    try {
      expect(reopened.getState().pages['new-one']?.properties.score).toBe(5);
      expect(reopened.getState().pages['new-two']?.properties.score).toBe(7);
      expect(sequenceNext(vault)).toBe(9);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
      expect(vault.text('Records/One.md')).toBe(sourceOne);
      expect(vault.text('Records/Two.md')).toBe(sourceTwo);
      expect(reopened.execute({ type: 'page.trash', id: 'new-two', now: 60 }).ok).toBe(true);
      expect(reopened.execute({ type: 'page.deleteForever', id: 'new-two' }).ok).toBe(true);
      expect(await reopened.flush()).toBe(true);
      expect((await reopened.createSequencedDatabaseRow(command('future', 'Future'))).ok).toBe(true);
      expect(reopened.getState().pages.future?.properties.score).toBe(9);
    } finally {
      await reopened.close();
    }
  });

  it('preserves the journal and existing rows when the complete receipt floor cannot be saved', async () => {
    const vault = new FailingMemoryVault();
    const session = await fixture(vault);
    try {
      vault.permanentFailPath = '.morrow/workspace.json';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) await session.close();
    }

    vault.permanentFailPath = null;
    const sourceOne = vault.text('Records/One.md');
    const sourceTwo = vault.text('Records/Two.md');
    const remainingCopy = vault.text('Records/Two copy.md');
    const journal = vault.text('.morrow/row-duplicate-recovery.json');
    const databaseText = vault.text('Records.md')!;
    vault.files.delete('Records/One copy.md');
    vault.external({ 'Records.md': databaseText.replace('sequenceNext: 9', 'sequenceNext: 5') });
    vault.permanentFailPath = 'Records.md';

    const blocked = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    expect(blocked.ok).toBe(false);
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe(journal);
    expect(vault.text('Records/One copy.md')).toBeUndefined();
    expect(vault.text('Records/Two copy.md')).toBe(remainingCopy);
    expect(vault.text('Records/One.md')).toBe(sourceOne);
    expect(vault.text('Records/Two.md')).toBe(sourceTwo);
    expect(sequenceNext(vault)).toBe(5);
  });

  it('keeps every receipt consumed when recovery compensates a partly trashed duplicate batch', async () => {
    const vault = new FailingMemoryVault();
    const session = await fixture(vault);
    try {
      vault.permanentFailPath = '.morrow/workspace.json';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      vault.permanentFailPath = null;
      expect(session.execute({ type: 'page.trash', id: 'new-one', now: 70 }).ok).toBe(true);
      expect(await session.flush()).toBe(true);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) await session.close();
    }

    const databaseText = vault.text('Records.md')!;
    vault.external({ 'Records.md': databaseText.replace('sequenceNext: 9', 'sequenceNext: 5') });
    const reopened = await open(vault);
    try {
      expect(reopened.getState().pages['new-one']?.trashedAt).not.toBeNull();
      expect(reopened.getState().pages['new-two']?.trashedAt).not.toBeNull();
      expect(sequenceNext(vault)).toBe(9);
      expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
      expect(reopened.execute({ type: 'page.deleteForever', id: 'new-one' }).ok).toBe(true);
      expect(reopened.execute({ type: 'page.deleteForever', id: 'new-two' }).ok).toBe(true);
      expect(await reopened.flush()).toBe(true);
      expect((await reopened.createSequencedDatabaseRow(command('future', 'Future'))).ok).toBe(true);
      expect(reopened.getState().pages.future?.properties.score).toBe(9);
    } finally {
      await reopened.close();
    }
  });

  it('does not return a partial snapshot when another opener completes recovery during the floor write', async () => {
    class ConcurrentOpenVault extends FailingMemoryVault {
      afterFloor: (() => Promise<void>) | null = null;

      override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
        const result = await super.apply(operations);
        if (this.afterFloor && operations.some((operation) => operation.op === 'write' && operation.path === 'Records.md')) {
          const callback = this.afterFloor;
          this.afterFloor = null;
          await callback();
        }
        return result;
      }
    }

    const vault = new ConcurrentOpenVault();
    const session = await fixture(vault);
    try {
      vault.permanentFailPath = '.morrow/workspace.json';
      expect((await duplicateRows(session, ['new-one', 'new-two'])).ok).toBe(false);
      expect(await session.close()).toBe(true);
    } finally {
      if (!session.isClosed) await session.close();
    }

    vault.permanentFailPath = null;
    const databaseText = vault.text('Records.md')!;
    vault.files.delete('Records/One copy.md');
    vault.external({ 'Records.md': databaseText.replace('sequenceNext: 9', 'sequenceNext: 5') });
    let secondScore: number | null = null;
    vault.afterFloor = async () => {
      const second = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
      if (!second.ok) throw new Error(`The second opener did not complete recovery: ${second.error}`);
      const score = second.value.getState().pages['new-one']?.properties.score;
      secondScore = typeof score === 'number' ? score : null;
      expect(second.value.getState().pages['new-two']?.properties.score).toBe(7);
      await second.value.close();
    };

    const first = await WorkspaceSession.open(new VaultRepository(vault, repositoryId), { delayMs: 60_000 });
    if (first.ok) await first.value.close();
    expect(secondScore).toBe(5);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toMatch(/concurrent duplicate recovery|reopen/i);
    expect(vault.text('Records/One copy.md')).toBeDefined();
    expect(vault.text('Records/Two copy.md')).toBeDefined();
    expect(vault.text('.morrow/row-duplicate-recovery.json')).toBe('');
    expect(sequenceNext(vault)).toBe(9);
  });
});
