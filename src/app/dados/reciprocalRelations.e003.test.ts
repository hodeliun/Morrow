// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { formulaResult } from '../../core/database';
import { validateGridFillRelationTargets } from '../../core/gridFill';
import {
  planDeletePropertyWithCleanup,
  planEnableInverseRelation,
  planRelationBatchUpdate,
  planUpdateRelationSettings,
} from '../../core/relations';
import { planPropertyConversion } from '../../core/propertyConversion';
import {
  encodePolarisDadosViewMarker,
} from '../../core/polarisDadosView';
import type { PolarisDadosViewData } from '../../core/polarisDadosView';
import { findUnrepresentablePageContent, hasUnrepresentableDatabaseSchema } from '../../core/vault/compatibility';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { DatabaseView } from '../components/database/DatabaseView';
import { PageEditor } from '../editor/PageEditor';
import { setPreferences } from '../platform/preferences';
import { setSession, stepProperties, useWorkspace } from '../workspace';

function LiveDatabaseView({ dbId }: { dbId: string }) {
  const state = useWorkspace();
  const page = state.pages[dbId];
  return page ? createElement(DatabaseView, { page, editable: true }) : null;
}

let idSeq = 0;
const newId = () => `e003-g67-${++idSeq}`;
const cleanups: Array<() => void> = [];

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function waitForSelector<T extends Element>(root: ParentNode, selector: string): Promise<T> {
  for (let i = 0; i < 40; i++) {
    const found = root.querySelector<T>(selector);
    if (found) return found;
    await flushTicks(1);
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function createVault() {
  const projectDbId = 'project-db';
  const taskDbId = 'task-db';
  const hostId = 'overview';
  const lv: PolarisDadosViewData = {
    version: 1,
    viewId: 'tasks-filter',
    sourceDatabaseId: projectDbId,
    title: 'Tasks for project',
    columnOrder: ['code', 'tasks', 'total'],
    filter: null,
    filterGroups: {
      combinator: 'and',
      groups: [
        {
          id: 'task-code',
          combinator: 'and',
          rules: [{ propertyId: 'tasks', op: 'contains', value: 'Task C' }],
        },
      ],
    },
  };
  const projectsMarkdown = `---
kind: database
customDbKey: keep-projects-yaml
database:
  displayPropertyId: code
  properties:
    - id: code
      name: Code
      type: text
      options: []
    - id: tasks
      name: Tasks
      type: relation
      relation: task-db
      options: []
    - id: total
      name: Total
      type: formula
      formula: 'rollup("Tasks", "Amount", "sum")'
      options: []
  views:
    - id: tbl
      name: Table
      type: table
      columns: [code, tasks, total]
---
# Projects
`;
  const tasksMarkdown = `---
kind: database
customDbKey: keep-tasks-yaml
database:
  displayPropertyId: code
  properties:
    - id: code
      name: Code
      type: text
      options: []
    - id: amount
      name: Amount
      type: number
      options: []
  views:
    - id: tbl
      name: Table
      type: table
      columns: [code, amount]
---
# Tasks
`;
  const hostMarkdown = `---
hostCustomKey: keep-overview-yaml
---
# Overview

${encodePolarisDadosViewMarker(lv)}
`;
  const vault = new MemoryVault({
    'Projects.md': projectsMarkdown,
    'Projects/Alpha.md': '---\nCode: P-A\n---\nAlpha project.\n',
    'Projects/Beta.md': '---\nCode: P-B\n---\nBeta project.\n',
    'Projects/Gamma.md': '---\nCode: P-C\n---\nGamma project.\n',
    'Tasks.md': tasksMarkdown,
    'Tasks/Task A.md': '---\nCode: T-A\nAmount: 10\n---\nTask A.\n',
    'Tasks/Task B.md': '---\nCode: T-B\nAmount: 20\n---\nTask B.\n',
    'Tasks/Task C.md': '---\nCode: T-C\nAmount: 30\n---\nTask C.\n',
    'Overview.md': hostMarkdown,
    '.morrow/workspace.json': JSON.stringify({
      version: 1,
      pages: {
        'Projects.md': { id: projectDbId, created: 1, order: 0 },
        'Projects/Alpha.md': { id: 'project-alpha', parent: projectDbId, created: 2, order: 0 },
        'Projects/Beta.md': { id: 'project-beta', parent: projectDbId, created: 3, order: 1 },
        'Projects/Gamma.md': { id: 'project-gamma', parent: projectDbId, created: 4, order: 2 },
        'Tasks.md': { id: taskDbId, created: 5, order: 1 },
        'Tasks/Task A.md': { id: 'task-a', parent: taskDbId, created: 6, order: 0 },
        'Tasks/Task B.md': { id: 'task-b', parent: taskDbId, created: 7, order: 1 },
        'Tasks/Task C.md': { id: 'task-c', parent: taskDbId, created: 8, order: 2 },
        'Overview.md': { id: hostId, created: 9, order: 2 },
      },
    }),
    '.morrow/recent.json': JSON.stringify({ version: 1, opened: {}, activity: {} }),
  });
  return { vault, projectDbId, taskDbId, hostId };
}

function propertyByName(session: WorkspaceSession, dbId: string, name: string) {
  const database = session.getState().pages[dbId]?.database;
  const property = database?.properties.find((candidate) => candidate.name === name);
  if (!database || !property) throw new Error(`Property not found: ${name}`);
  return { database, property };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  document.body.innerHTML = '';
  await flushTicks(2);
});

describe('E003-G67 (#379 · PAR-028): reciprocal relation creation and undo', () => {
  it('protects inverse-single owners and keeps inverse-multiple seed links through one undo', async () => {
    const { vault, projectDbId, taskDbId } = createVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const initial = session.getState();
    const sourceDb = initial.pages[projectDbId]!;
    const targetDb = initial.pages[taskDbId]!;
    const sourceProp = sourceDb.database!.properties.find((prop) => prop.id === 'tasks')!;
    const inverseProp = {
      id: 'project-relation',
      name: 'Project',
      type: 'relation' as const,
      options: [],
      relation: projectDbId,
      relationLimit: 'single' as const,
      inversePropertyId: sourceProp.id,
    };
    const linkedSource = { ...sourceProp, inversePropertyId: inverseProp.id };
    const setup = session.executeAll([
      {
        type: 'database.set',
        id: projectDbId,
        database: {
          ...sourceDb.database!,
          properties: sourceDb.database!.properties.map((property) =>
            property.id === sourceProp.id ? linkedSource : property,
          ),
        },
        now: 40,
      },
      {
        type: 'database.set',
        id: taskDbId,
        database: { ...targetDb.database!, properties: [...targetDb.database!.properties, inverseProp] },
        now: 40,
      },
      { type: 'page.setProperties', id: 'project-alpha', values: { [sourceProp.id]: ['Task A'] }, now: 41 },
      { type: 'page.setProperties', id: 'task-a', values: { [inverseProp.id]: ['Alpha'] }, now: 41 },
    ]);
    expect(setup.ok).toBe(true);

    const update = [{ rowId: 'project-gamma', propertyId: sourceProp.id, value: ['Task A'] }];
    const protectedSource = [{ rowId: 'project-alpha', propertyId: sourceProp.id, value: ['Task A'] }];
    expect(validateGridFillRelationTargets(session.getState(), projectDbId, update, protectedSource).ok).toBe(false);
    expect(session.getState().pages['project-alpha']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['project-gamma']!.properties[sourceProp.id]).toBeUndefined();

    const currentTargetDb = session.getState().pages[taskDbId]!;
    const multipleSetup = session.execute({
      type: 'database.set',
      id: taskDbId,
      database: {
        ...currentTargetDb.database!,
        properties: currentTargetDb.database!.properties.map((property) =>
          property.id === inverseProp.id ? { ...property, relationLimit: 'multiple' as const } : property,
        ),
      },
      now: 42,
    });
    expect(multipleSetup.ok).toBe(true);
    expect(validateGridFillRelationTargets(session.getState(), projectDbId, update, protectedSource).ok).toBe(true);
    const applied = session.applyPilotDataCells({
      databaseId: projectDbId,
      cells: update,
      expectedRevision: session.pilotDataRevision(projectDbId),
    });
    expect(applied.ok).toBe(true);
    expect(session.getState().pages['project-alpha']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['project-gamma']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-a']!.properties[inverseProp.id]).toEqual(['Alpha', 'Gamma']);
    expect(session.pilotDataHistorySnapshot(projectDbId).canUndo).toBe(true);

    const undone = session.pilotDataHistoryChange({
      databaseId: projectDbId,
      direction: 'undo',
      expectedRevision: session.pilotDataRevision(projectDbId),
    });
    expect(undone.ok).toBe(true);
    expect(session.getState().pages['project-alpha']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['project-gamma']!.properties[sourceProp.id]).toBeUndefined();
    expect(session.getState().pages['task-a']!.properties[inverseProp.id]).toEqual(['Alpha']);
    await session.flush();
  });

  it('creates and unlinks inverses atomically, syncs single/multiple edits, keeps native rollups, filters and display labels, and reopens from Markdown', async () => {
    setPreferences({ locale: 'en', readingMode: false });
    const { vault, projectDbId, taskDbId, hostId } = createVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const originHost = document.createElement('div');
    const noteHost = document.createElement('div');
    document.body.append(originHost, noteHost);
    const originRoot = createRoot(originHost);
    const noteRoot = createRoot(noteHost);
    cleanups.push(() => {
      act(() => {
        originRoot.unmount();
        noteRoot.unmount();
      });
      originHost.remove();
      noteHost.remove();
    });

    await act(async () => {
      originRoot.render(createElement(LiveDatabaseView, { dbId: projectDbId }));
      noteRoot.render(
        createElement(PageEditor, {
          pageId: hostId,
          doc: session.getState().docs[hostId]!,
          editable: true,
          find: null,
          onExitTop: () => {},
          onDirty: () => {},
        }),
      );
    });
    const linkedRoot = await waitForSelector<HTMLElement>(noteHost, '.polaris-dados-linked-provider-root');
    await flushTicks(8);

    // Create the inverse property from Relation settings. One undo removes both schema edits.
    const tasksHeader = [...originHost.querySelectorAll<HTMLButtonElement>('th[data-col-id] button.db-header')].find(
      (button) => button.textContent?.includes('Tasks'),
    );
    expect(tasksHeader).toBeTruthy();
    await act(async () => tasksHeader!.click());
    const inverseName = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="relation-inverse-name"]',
    );
    await act(async () => setInputValue(inverseName, 'Project'));
    await act(async () => {
      setSelectValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="relation-inverse-limit"]')!,
        'single',
      );
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="relation-inverse-create"]')!.click();
    });
    await flushTicks(3);

    const sourceTasks = propertyByName(session, projectDbId, 'Tasks').property;
    const targetProject = propertyByName(session, taskDbId, 'Project').property;
    expect(sourceTasks).toMatchObject({ type: 'relation', relation: taskDbId, inversePropertyId: targetProject.id });
    expect(targetProject).toMatchObject({
      type: 'relation',
      relation: projectDbId,
      relationLimit: 'single',
      inversePropertyId: sourceTasks.id,
    });
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    expect(session.getState().pages[projectDbId]!.database!.properties.find((prop) => prop.id === sourceTasks.id))
      .not.toHaveProperty('inversePropertyId');
    expect(session.getState().pages[taskDbId]!.database!.properties.some((prop) => prop.id === targetProject.id)).toBe(
      false,
    );
    await act(async () => {
      expect(stepProperties('redo')).toBe(true);
    });
    expect(propertyByName(session, projectDbId, 'Tasks').property.inversePropertyId).toBe(targetProject.id);

    // The native target selector searches target rows by their configured display property.
    const alphaRelationCell = await waitForSelector<HTMLButtonElement>(
      originHost,
      'td[data-row-id="project-alpha"][data-col-id="tasks"] button.prop-select',
    );
    await act(async () => alphaRelationCell.click());
    const targetSearch = await waitForSelector<HTMLInputElement>(document.body, 'input[aria-label="Search pages"]');
    await act(async () => setInputValue(targetSearch, 'T-B'));
    await flushTicks(2);
    const searchedTarget = [...document.body.querySelectorAll<HTMLButtonElement>('.relation-option')].find(
      (button) => button.textContent?.includes('T-B'),
    );
    expect(searchedTarget).toBeTruthy();
    await act(async () => searchedTarget!.click());
    await flushTicks(2);

    // Multiple source links populate both inverse rows; the native 2.3 rollup resolves the target database.
    await act(async () => {
      const { setValue } = await import('../components/database/data');
      expect(setValue('project-alpha', sourceTasks.id, ['Task A', 'Task B'])).toBe(true);
      expect(setValue('project-beta', sourceTasks.id, ['Task C'])).toBe(true);
    });
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Alpha']);
    expect(session.getState().pages['task-b']!.properties[targetProject.id]).toEqual(['Alpha']);
    expect(session.getState().pages['task-c']!.properties[targetProject.id]).toEqual(['Beta']);
    const alpha = session.getState().pages['project-alpha']!;
    expect(formulaResult(alpha, propertyByName(session, projectDbId, 'Total').property, propertyByName(session, projectDbId, 'Total').database).value).toBe(30);
    expect(
      originHost.querySelector('td[data-row-id="project-beta"][data-col-id="tasks"] .relation-chip')?.textContent,
    ).toBe('T-C');

    // Setting the source relation to single keeps one title and updates the inverse side atomically.
    await act(async () => {
      tasksHeader!.click();
    });
    const sourceLimit = await waitForSelector<HTMLSelectElement>(
      document.body,
      'select[data-action="relation-limit-select"]',
    );
    await act(async () => setSelectValue(sourceLimit, 'single'));
    await flushTicks(3);
    expect(propertyByName(session, projectDbId, 'Tasks').property.relationLimit).toBe('single');
    expect(session.getState().pages['project-alpha']!.properties[sourceTasks.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-b']!.properties[targetProject.id]).toBeUndefined();
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Alpha']);

    // A second project takes Task A from Alpha because the inverse is single; one undo restores both sides.
    const { setValue } = await import('../components/database/data');
    await act(async () => {
      expect(setValue('project-gamma', sourceTasks.id, ['Task A'])).toBe(true);
    });
    expect(session.getState().pages['project-alpha']!.properties[sourceTasks.id]).toBeUndefined();
    expect(session.getState().pages['project-gamma']!.properties[sourceTasks.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Gamma']);
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    expect(session.getState().pages['project-alpha']!.properties[sourceTasks.id]).toEqual(['Task A']);
    expect(session.getState().pages['project-gamma']!.properties[sourceTasks.id]).toBeUndefined();
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Alpha']);
    await act(async () => {
      expect(stepProperties('redo')).toBe(true);
    });
    expect(session.getState().pages['project-gamma']!.properties[sourceTasks.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Gamma']);

    // The linked Polaris Dados view filters using the target database's display property.
    await flushTicks(4);
    expect([...linkedRoot.querySelectorAll('tbody tr')].map((row) => row.getAttribute('data-row-id'))).toEqual([
      'project-beta',
    ]);
    expect(linkedRoot.querySelector('tbody tr[data-row-id="project-beta"] td[data-col-id="tasks"]')?.textContent).toContain(
      'T-C',
    );
    expect(
      originHost.querySelector('td[data-row-id="project-gamma"][data-col-id="total"]')?.textContent,
    ).toContain('10');

    // Unlink leaves both columns and values intact; one undo restores only the reciprocal metadata.
    await act(async () => {
      tasksHeader!.click();
    });
    const unlink = await waitForSelector<HTMLButtonElement>(
      document.body,
      'button[data-action="relation-inverse-unlink"]',
    );
    await act(async () => unlink.click());
    await flushTicks(3);
    expect(session.getState().pages['project-gamma']!.properties[sourceTasks.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-a']!.properties[targetProject.id]).toEqual(['Gamma']);
    expect(propertyByName(session, projectDbId, 'Tasks').property).not.toHaveProperty('inversePropertyId');
    expect(propertyByName(session, taskDbId, 'Project').property).not.toHaveProperty('inversePropertyId');
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    expect(propertyByName(session, projectDbId, 'Tasks').property.inversePropertyId).toBe(targetProject.id);
    expect(propertyByName(session, taskDbId, 'Project').property.inversePropertyId).toBe(sourceTasks.id);

    // Create another relation and its inverse directly in the property form. A single undo removes both.
    const addColumn = await waitForSelector<HTMLButtonElement>(originHost, 'th.db-col-add button');
    await act(async () => addColumn.click());
    const newName = await waitForSelector<HTMLInputElement>(document.body, 'input[data-action="prop-create-name"]');
    await act(async () => setInputValue(newName, 'Related tasks'));
    const typeButton = await waitForSelector<HTMLButtonElement>(document.body, 'button[data-action="prop-create-type"]');
    await act(async () => typeButton.click());
    const typeSearch = await waitForSelector<HTMLInputElement>(document.body, '.select-popover .select-search input');
    await act(async () => setInputValue(typeSearch, 'relation'));
    await flushTicks(2);
    const relationOption = [...document.body.querySelectorAll<HTMLButtonElement>('.select-popover [role="option"]')].find(
      (option) => option.textContent?.trim() === 'Relation',
    );
    expect(relationOption).toBeTruthy();
    await act(async () => relationOption!.click());
    await flushTicks(2);
    await act(async () => {
      setSelectValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="prop-create-relation-target"]')!,
        taskDbId,
      );
      setSelectValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="prop-create-relation-limit"]')!,
        'single',
      );
      const inverseToggle = document.body.querySelector<HTMLInputElement>('input[data-action="prop-create-inverse-toggle"]')!;
      inverseToggle.click();
    });
    const createdInverseName = await waitForSelector<HTMLInputElement>(
      document.body,
      'input[data-action="prop-create-inverse-name"]',
    );
    await act(async () => setInputValue(createdInverseName, 'Related projects'));
    await act(async () => {
      setSelectValue(
        document.body.querySelector<HTMLSelectElement>('select[data-action="prop-create-inverse-limit"]')!,
        'multiple',
      );
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[data-action="prop-create-submit"]')!.click();
    });
    await flushTicks(3);
    const createdRelation = propertyByName(session, projectDbId, 'Related tasks').property;
    const createdInverse = propertyByName(session, taskDbId, 'Related projects').property;
    expect(createdRelation).toMatchObject({
      type: 'relation',
      relation: taskDbId,
      relationLimit: 'single',
      inversePropertyId: createdInverse.id,
    });
    expect(createdInverse.inversePropertyId).toBe(createdRelation.id);
    await act(async () => {
      expect(stepProperties('undo')).toBe(true);
    });
    expect(session.getState().pages[projectDbId]!.database!.properties.some((prop) => prop.id === createdRelation.id)).toBe(
      false,
    );
    expect(session.getState().pages[taskDbId]!.database!.properties.some((prop) => prop.id === createdInverse.id)).toBe(
      false,
    );
    await act(async () => {
      expect(stepProperties('redo')).toBe(true);
    });

    // Persist all metadata and row values, then reopen the same synthetic vault.
    expect(await session.flush()).toBe(true);
    expect(vault.text('Projects.md')).toContain('inversePropertyId:');
    expect(vault.text('Projects.md')).toContain('relationLimit: single');
    expect(vault.text('Projects.md')).toContain('customDbKey: keep-projects-yaml');
    expect(vault.text('Tasks.md')).toContain('inversePropertyId:');
    expect(vault.text('Tasks/Task A.md')).toContain('[[Gamma]]');
    const reopenedResult = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!reopenedResult.ok) throw new Error(reopenedResult.error);
    const reopened = reopenedResult.value;
    cleanups.push(() => void reopened.close());
    const reopenedTasks = reopened
      .getState()
      .pages[projectDbId]!.database!.properties.find((prop) => prop.name === 'Tasks')!;
    const reopenedProject = reopened
      .getState()
      .pages[taskDbId]!.database!.properties.find((prop) => prop.name === 'Project')!;
    expect(reopenedTasks.inversePropertyId).toBe(reopenedProject.id);
    expect(reopenedTasks.relationLimit).toBe('single');
    expect(reopenedProject.inversePropertyId).toBe(reopenedTasks.id);
    expect(reopened.getState().pages['task-a']!.properties[reopenedProject.id]).toEqual(['Gamma']);
    expect(reopened.getState().pages['project-gamma']!.id).toBe('project-gamma');
  }, 20_000);

  it('rejects cardinality conflicts with unresolved titles, guards protected databases, and cleans partner metadata on delete/conversion', async () => {
    const { vault, projectDbId, taskDbId } = createVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const initial = session.getState();
    const projectDb = initial.pages[projectDbId]!;
    const taskDb = initial.pages[taskDbId]!;
    const sourceProp = projectDb.database!.properties.find((prop) => prop.id === 'tasks')!;
    const sourceInverse = {
      ...sourceProp,
      relationLimit: 'multiple' as const,
      inversePropertyId: 'project-relation',
    };
    const targetInverse = {
      id: 'project-relation',
      name: 'Project',
      type: 'relation' as const,
      options: [],
      relation: projectDbId,
      relationLimit: 'single' as const,
      inversePropertyId: sourceProp.id,
    };
    const unlinkedTargetProp = { ...targetInverse };
    delete (unlinkedTargetProp as { inversePropertyId?: string }).inversePropertyId;
    const linkedState = {
      ...initial,
      pages: {
        ...initial.pages,
        [projectDbId]: {
          ...projectDb,
          database: {
            ...projectDb.database!,
            properties: projectDb.database!.properties.map((prop) =>
              prop.id === sourceProp.id ? sourceInverse : prop,
            ),
          },
        },
        [taskDbId]: {
          ...taskDb,
          database: {
            ...taskDb.database!,
            properties: [...taskDb.database!.properties, targetInverse],
          },
        },
      },
    };
    const danglingState = {
      ...linkedState,
      pages: {
        ...linkedState.pages,
        [projectDbId]: {
          ...linkedState.pages[projectDbId]!,
          database: {
            ...linkedState.pages[projectDbId]!.database!,
            properties: linkedState.pages[projectDbId]!.database!.properties.map((prop) =>
              prop.id === sourceProp.id ? { ...prop, inversePropertyId: undefined } : prop,
            ),
          },
        },
        [taskDbId]: {
          ...linkedState.pages[taskDbId]!,
          database: {
            ...linkedState.pages[taskDbId]!.database!,
            properties: [...taskDb.database!.properties, unlinkedTargetProp],
          },
        },
        'project-alpha': {
          ...linkedState.pages['project-alpha']!,
          properties: { ...linkedState.pages['project-alpha']!.properties, [sourceProp.id]: ['Task A'] },
        },
        'task-a': {
          ...linkedState.pages['task-a']!,
          properties: { ...linkedState.pages['task-a']!.properties, [targetInverse.id]: ['Missing task'] },
        },
      },
    };
    const danglingPlan = planEnableInverseRelation({
      state: danglingState,
      dbId: projectDbId,
      propId: sourceProp.id,
      mode: 'link',
      inversePropId: targetInverse.id,
      now: 10,
    });
    expect(danglingPlan.ok).toBe(false);
    if (!danglingPlan.ok) expect(danglingPlan.reason).toContain('including unresolved targets');

    const protectedSource = planRelationBatchUpdate(
      linkedState,
      [{ rowId: 'project-alpha', propId: sourceProp.id, value: ['Task A'] }],
      { protectedIds: new Set([projectDbId]), now: 11 },
    );
    expect(protectedSource.ok).toBe(false);
    const protectedTarget = planRelationBatchUpdate(
      linkedState,
      [{ rowId: 'project-alpha', propId: sourceProp.id, value: ['Task A'] }],
      { protectedIds: new Set([taskDbId]), now: 12 },
    );
    expect(protectedTarget.ok).toBe(false);

    const blockedDelete = planDeletePropertyWithCleanup({
      state: linkedState,
      dbId: projectDbId,
      propId: sourceProp.id,
      protectedIds: new Set([taskDbId]),
      now: 13,
    });
    expect(blockedDelete.ok).toBe(false);
    const deletePlan = planDeletePropertyWithCleanup({
      state: linkedState,
      dbId: projectDbId,
      propId: sourceProp.id,
      now: 14,
    });
    expect(deletePlan.ok).toBe(true);
    if (deletePlan.ok) {
      const partnerSchema = deletePlan.commands.find(
        (command) => command.type === 'database.set' && command.id === taskDbId,
      );
      const cleanedInverse =
        partnerSchema?.type === 'database.set'
          ? partnerSchema.database.properties.find((prop) => prop.id === targetInverse.id)
          : undefined;
      expect(cleanedInverse).toBeDefined();
      expect(cleanedInverse).not.toHaveProperty('inversePropertyId');
    }

    const conversion = planPropertyConversion({
      state: linkedState,
      databaseId: projectDbId,
      propertyId: sourceProp.id,
      targetType: 'text',
      newId,
      now: 15,
      confirmLoss: true,
      protectedRowIds: new Set(),
    });
    expect(conversion.ok).toBe(true);
    if (conversion.ok) {
      const partnerSchema = conversion.commands.find(
        (command) => command.type === 'database.set' && command.id === taskDbId,
      );
      const cleanedInverse =
        partnerSchema?.type === 'database.set'
          ? partnerSchema.database.properties.find((prop) => prop.id === targetInverse.id)
          : undefined;
      expect(cleanedInverse).toBeDefined();
      expect(cleanedInverse).not.toHaveProperty('inversePropertyId');
    }

    const targetChanged = planUpdateRelationSettings({
      state: {
        ...linkedState,
        pages: {
          ...linkedState.pages,
          'task-archive-db': {
            ...taskDb,
            id: 'task-archive-db',
            title: 'Task archive',
            parentId: null,
            database: { ...taskDb.database!, properties: taskDb.database!.properties, views: [] },
          },
          'project-alpha': {
            ...linkedState.pages['project-alpha']!,
            properties: { ...linkedState.pages['project-alpha']!.properties, [sourceProp.id]: ['Task A', 'Task B'] },
          },
        },
      },
      dbId: projectDbId,
      propId: sourceProp.id,
      nextRelation: 'task-archive-db',
      nextLimit: 'single',
      now: 16,
    });
    expect(targetChanged.ok).toBe(true);
    if (targetChanged.ok) {
      expect(targetChanged.commands.some((command) => command.type === 'page.setProperties')).toBe(true);
      expect(targetChanged.touchedCells).toContainEqual({ rowId: 'project-alpha', propertyId: sourceProp.id });
    }

    const invalidLimit = `---
kind: database
database:
  properties:
    - id: tasks
      name: Tasks
      type: relation
      relation: task-db
      relationLimit: unlimited
---
# Projects
`;
    const invalidInverse = invalidLimit.replace('relationLimit: unlimited', 'inversePropertyId: "bad id"');
    expect(hasUnrepresentableDatabaseSchema(invalidLimit)).toBe(true);
    expect(findUnrepresentablePageContent(invalidLimit)).toContain('relation cardinality');
    expect(hasUnrepresentableDatabaseSchema(invalidInverse)).toBe(true);
    expect(findUnrepresentablePageContent(invalidInverse)).toContain('inverse relation');
  });

  it('rejects ambiguous reciprocal titles before clear, backfill, linking, or single reassignment', async () => {
    const { vault, projectDbId, taskDbId } = createVault();
    const opened = await WorkspaceSession.open(new VaultRepository(vault, newId), { delayMs: 0 });
    if (!opened.ok) throw new Error(opened.error);
    const session = opened.value;
    setSession(session);
    cleanups.push(() => void session.close());

    const initial = session.getState();
    const sourceDb = initial.pages[projectDbId]!;
    const targetDb = initial.pages[taskDbId]!;
    const sourceProp = sourceDb.database!.properties.find((prop) => prop.id === 'tasks')!;
    const inverseProp = {
      id: 'project-relation',
      name: 'Project',
      type: 'relation' as const,
      options: [],
      relation: projectDbId,
      relationLimit: 'single' as const,
      inversePropertyId: sourceProp.id,
    };
    const linkedSourceProp = { ...sourceProp, inversePropertyId: inverseProp.id };
    const setup = session.executeAll([
      {
        type: 'database.set',
        id: projectDbId,
        database: {
          ...sourceDb.database!,
          properties: sourceDb.database!.properties.map((prop) =>
            prop.id === sourceProp.id ? linkedSourceProp : prop,
          ),
        },
        now: 30,
      },
      {
        type: 'database.set',
        id: taskDbId,
        database: { ...targetDb.database!, properties: [...targetDb.database!.properties, inverseProp] },
        now: 30,
      },
      {
        type: 'page.create',
        id: 'project-alpha-duplicate',
        parentId: projectDbId,
        title: 'aLPHa',
        properties: { [sourceProp.id]: ['Task A'] },
        now: 31,
      },
      {
        type: 'page.setProperties',
        id: 'project-alpha',
        values: { [sourceProp.id]: ['Task A'] },
        now: 31,
      },
      {
        type: 'page.setProperties',
        id: 'task-a',
        values: { [inverseProp.id]: ['Alpha'] },
        now: 31,
      },
    ]);
    expect(setup.ok).toBe(true);
    expect(await session.flush()).toBe(true);

    const beforeClear = JSON.stringify([...vault.files.entries()]);
    const clear = session.clearPilotDataCells({
      databaseId: projectDbId,
      cells: [{ rowId: 'project-alpha', propertyId: sourceProp.id }],
      expectedRevision: session.pilotDataRevision(projectDbId),
    });
    expect(clear.ok).toBe(false);
    if (clear.ok) throw new Error('An ambiguous reciprocal clear must be rejected.');
    expect(clear.message).toContain('matches multiple live rows in the source database');
    expect(session.getState().pages['project-alpha']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['project-alpha-duplicate']!.properties[sourceProp.id]).toEqual(['Task A']);
    expect(session.getState().pages['task-a']!.properties[inverseProp.id]).toEqual(['Alpha']);
    expect(await session.flush()).toBe(true);
    expect(JSON.stringify([...vault.files.entries()])).toBe(beforeClear);

    const linkedState = session.getState();
    const singleReassignment = planRelationBatchUpdate(linkedState, [
      { rowId: 'project-gamma', propId: sourceProp.id, value: ['Task A'] },
    ]);
    expect(singleReassignment.ok).toBe(false);
    if (!singleReassignment.ok) {
      expect(singleReassignment.reason).toContain('matches multiple live rows in the source database');
    }
    expect(linkedState.pages['project-gamma']!.properties[sourceProp.id]).toBeUndefined();

    const unlinkedSourceProp = { ...linkedSourceProp };
    delete (unlinkedSourceProp as { inversePropertyId?: string }).inversePropertyId;
    const unlinkedInverseProp = { ...inverseProp };
    delete (unlinkedInverseProp as { inversePropertyId?: string }).inversePropertyId;
    const promotionState = {
      ...linkedState,
      pages: {
        ...linkedState.pages,
        [projectDbId]: {
          ...linkedState.pages[projectDbId]!,
          database: {
            ...linkedState.pages[projectDbId]!.database!,
            properties: linkedState.pages[projectDbId]!.database!.properties.map((prop) =>
              prop.id === sourceProp.id ? unlinkedSourceProp : prop,
            ),
          },
        },
        [taskDbId]: {
          ...linkedState.pages[taskDbId]!,
          database: {
            ...linkedState.pages[taskDbId]!.database!,
            properties: linkedState.pages[taskDbId]!.database!.properties.map((prop) =>
              prop.id === inverseProp.id ? unlinkedInverseProp : prop,
            ),
          },
        },
      },
    };
    const blockedPromotion = planEnableInverseRelation({
      state: promotionState,
      dbId: projectDbId,
      propId: sourceProp.id,
      mode: 'link',
      inversePropId: inverseProp.id,
      now: 32,
    });
    expect(blockedPromotion.ok).toBe(false);
    if (!blockedPromotion.ok) {
      expect(blockedPromotion.reason).toContain('matches multiple live rows in the source database');
    }

    const duplicateTarget = {
      ...linkedState.pages['task-a']!,
      id: 'task-a-duplicate',
      title: 'task a',
    };
    const ambiguousTargetState = {
      ...linkedState,
      pages: { ...linkedState.pages, [duplicateTarget.id]: duplicateTarget },
    };
    const blockedTargetLink = planRelationBatchUpdate(ambiguousTargetState, [
      { rowId: 'project-gamma', propId: sourceProp.id, value: ['Task A'] },
    ]);
    expect(blockedTargetLink.ok).toBe(false);
    if (!blockedTargetLink.ok) {
      expect(blockedTargetLink.reason).toContain('matches multiple live rows in the target database');
    }
    expect(ambiguousTargetState.pages['project-gamma']!.properties[sourceProp.id]).toBeUndefined();

    const blockedTargetPromotion = planEnableInverseRelation({
      state: {
        ...promotionState,
        pages: { ...promotionState.pages, [duplicateTarget.id]: duplicateTarget },
      },
      dbId: projectDbId,
      propId: sourceProp.id,
      mode: 'link',
      inversePropId: inverseProp.id,
      now: 33,
    });
    expect(blockedTargetPromotion.ok).toBe(false);
    if (!blockedTargetPromotion.ok) {
      expect(blockedTargetPromotion.reason).toContain('matches multiple live rows in the target database');
    }
  });
});
