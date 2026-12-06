import { describe, expect, it } from 'vitest';
import type { Command } from '../core/commands';
import { bindFormulaReferences } from '../core/formulaBindings';
import type { DatabaseDef, PropDef, PropValue } from '../core/model';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';
import { readPageText } from '../core/vault/pageFile';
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
  failuresRemaining = 0;

  override async apply(operations: VaultOp[]): Promise<VaultOpResult[]> {
    const index = this.failPath
      ? operations.findIndex((operation) => operation.op === 'write' && operation.path === this.failPath)
      : -1;
    if (index < 0 || this.failuresRemaining <= 0) return super.apply(operations);
    this.batches.push(operations.slice());
    this.failuresRemaining--;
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
