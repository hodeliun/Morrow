import { describe, expect, it } from 'vitest';
import type { DatabaseDef } from '../core/model';
import { MemoryVault } from './memoryVault';
import { WorkspaceSession } from './session';
import { VaultRepository } from './vaultRepository';

let repositorySequence = 0;

async function open(vault: MemoryVault): Promise<WorkspaceSession> {
  const opened = await WorkspaceSession.open(
    new VaultRepository(vault, () => `database-action-repository-${++repositorySequence}`),
    { delayMs: 60_000 },
  );
  if (!opened.ok) throw new Error(opened.error);
  return opened.value;
}

function schema(): DatabaseDef {
  return {
    properties: [
      { id: 'checked', name: 'Checked', type: 'checkbox', options: [] },
      { id: 'other', name: 'Other', type: 'checkbox', options: [] },
      { id: 'label', name: 'Label', type: 'text', options: [] },
    ],
    views: [],
    actions: [
      {
        id: 'create-follow-up',
        name: 'Create follow-up',
        type: 'createRow',
        disabledWhen: { prop: 'checked', op: 'checked', value: null },
      },
    ],
  };
}

async function seed(vault: MemoryVault): Promise<WorkspaceSession> {
  const session = await open(vault);
  const result = session.execute({
    type: 'page.create',
    id: 'db-actions',
    parentId: null,
    title: 'Actions',
    kind: 'database',
    database: schema(),
    now: 1,
  });
  if (!result.ok) throw new Error(result.error);
  if (!(await session.flush())) throw new Error(session.saveStatus.error ?? 'The action database did not save.');
  return session;
}

function currentSchema(session: WorkspaceSession): DatabaseDef {
  const database = session.getState().pages['db-actions']?.database;
  if (!database) throw new Error('The synthetic action database is missing.');
  return database;
}

async function expectRejectedSchemaChange(
  changedDatabase: (current: DatabaseDef) => DatabaseDef,
): Promise<void> {
  const vault = new MemoryVault();
  const first = await seed(vault);
  const initial = currentSchema(first);
  try {
    const rejected = first.execute({
      type: 'database.set',
      id: 'db-actions',
      database: changedDatabase(initial),
      now: 2,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toMatch(/action/i);
    expect(currentSchema(first)).toEqual(initial);
    expect(await first.flush()).toBe(true);
  } finally {
    await first.close();
  }

  const reopened = await open(vault);
  try {
    expect(currentSchema(reopened).actions?.[0]?.disabledWhen).toEqual({
      prop: 'checked',
      op: 'checked',
      value: null,
    });
    expect(currentSchema(reopened).properties.find((property) => property.id === 'checked')?.type).toBe('checkbox');
  } finally {
    await reopened.close();
  }
}

describe('table action schema safeguards (#396)', () => {
  it('rejects deleting a checkbox referenced by an action and preserves it after reopening', async () => {
    await expectRejectedSchemaChange((database) => ({
      ...database,
      properties: database.properties.filter((property) => property.id !== 'checked'),
    }));
  });

  it('rejects converting a referenced checkbox and preserves it after reopening', async () => {
    await expectRejectedSchemaChange((database) => ({
      ...database,
      properties: database.properties.map((property) =>
        property.id === 'checked' ? { ...property, type: 'text' as const } : property,
      ),
    }));
  });

  it('rejects a sequence-shaped disabledWhen op before normalization can drop the condition', async () => {
    const vault = new MemoryVault();
    const first = await seed(vault);
    const initial = currentSchema(first);
    try {
      const malformed = {
        ...initial,
        actions: initial.actions?.map((action) => ({
          ...action,
          disabledWhen: { prop: 'checked', op: ['checked'], value: null },
        })),
      } as unknown as DatabaseDef;
      const rejected = first.execute({
        type: 'database.set', id: 'db-actions', database: malformed, now: 2,
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toMatch(/action/i);
      expect(currentSchema(first)).toEqual(initial);
      expect(await first.flush()).toBe(true);
    } finally {
      await first.close();
    }

    const reopened = await open(vault);
    try {
      expect(currentSchema(reopened).actions?.[0]?.disabledWhen).toEqual({
        prop: 'checked', op: 'checked', value: null,
      });
    } finally {
      await reopened.close();
    }
  });

  it('allows a valid action reconfiguration before removing the former condition property', async () => {
    const vault = new MemoryVault();
    const first = await seed(vault);
    try {
      const current = currentSchema(first);
      const reconfigured = first.execute({
        type: 'database.set',
        id: 'db-actions',
        database: {
          ...current,
          actions: current.actions?.map((action) => ({
            ...action,
            disabledWhen: { prop: 'other', op: 'checked', value: null },
          })),
        },
        now: 2,
      });
      expect(reconfigured.ok).toBe(true);
      expect(await first.flush()).toBe(true);
    } finally {
      await first.close();
    }

    const reopened = await open(vault);
    try {
      const current = currentSchema(reopened);
      expect(current.actions?.[0]?.disabledWhen?.prop).toBe('other');
      const removed = reopened.execute({
        type: 'database.set',
        id: 'db-actions',
        database: {
          ...current,
          properties: current.properties.filter((property) => property.id !== 'checked'),
        },
        now: 3,
      });
      expect(removed.ok).toBe(true);
      expect(await reopened.flush()).toBe(true);
    } finally {
      await reopened.close();
    }

    const afterRemoval = await open(vault);
    try {
      const current = currentSchema(afterRemoval);
      expect(current.properties.some((property) => property.id === 'checked')).toBe(false);
      expect(current.actions?.[0]?.disabledWhen).toEqual({ prop: 'other', op: 'checked', value: null });
    } finally {
      await afterRemoval.close();
    }
  });
});
