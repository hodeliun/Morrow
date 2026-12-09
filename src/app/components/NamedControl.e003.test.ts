// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EditorContent } from '@tiptap/react';
import type { DocNode, NamedControlDef } from '../../core/model';
import type { Command } from '../../core/commands';
import { dateRangeForPreset } from '../../core/dateRanges';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
import { undoRedo } from '../editor/commits';
import { NamedControl } from '../editor/NamedControl';
import { t } from '../i18n';
import {
  clearPropertyHistory,
  getWorkspaceSessionGeneration,
  run,
  setSession,
  stepProperties,
} from '../workspace';
import { registerPageEditorCoordinator } from '../editor/pageEditorCoordination';
import type { PageEditorCoordinator } from '../editor/pageEditorCoordination';
import { stepNamedControlHistory } from '../editor/namedControlHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PAGE_ID = 'scalar-ui';
let activeSession: WorkspaceSession | null = null;
let activeEditor: Editor | null = null;
let coordinator: PageEditorCoordinator | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  coordinator?.dispose();
  coordinator = null;
  activeEditor?.destroy();
  activeEditor = null;
  clearPropertyHistory();
  if (activeSession) await activeSession.close();
  activeSession = null;
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function nativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function nativeSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function typeByCharacter(input: HTMLInputElement, value: string): void {
  input.focus();
  input.select();
  for (const [index, character] of [...value].entries()) {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: character, bubbles: true }));
    nativeInputValue(input, index === 0 ? character : `${input.value}${character}`);
    input.dispatchEvent(new KeyboardEvent('keyup', { key: character, bubbles: true }));
  }
}

function input(host: HTMLElement, name: string): HTMLInputElement {
  const found = host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);
  if (!found) throw new Error(`Missing ${name} control input.`);
  return found;
}

function controlValue(id: string): unknown {
  return activeSession!.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === id)?.value;
}

it('renders, edits, configures and histories supported scalar controls in the coordinated editor', async () => {
  const opened = await WorkspaceSession.open(new VaultRepository(new MemoryVault(), () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  clearPropertyHistory();
  const controls: NamedControlDef[] = [
    {
      id: 'contact',
      name: 'Contact',
      type: 'text',
      textFormat: 'email',
      value: 'ada@example.com',
      defaultValue: 'new@example.com',
    },
    {
      id: 'amount',
      name: 'Amount',
      type: 'number',
      value: 12,
      defaultValue: 12,
      format: { min: 10, max: 50, step: 1 },
    },
    {
      id: 'range',
      name: 'Range',
      type: 'slider',
      value: 12.5,
      defaultValue: null,
      format: { min: 2, max: 20 },
    },
    { id: 'complete', name: 'Complete', type: 'checkbox', value: false, defaultValue: true },
    { id: 'due', name: 'Due date', type: 'date', value: null, defaultValue: '2026-12-07' },
  ];
  const markerContent: DocNode[] = controls.flatMap((control, index): DocNode[] => [
    ...(index > 0 ? [{ type: 'text', text: ' ' }] : []),
    {
      type: 'namedControl',
      attrs: { controlId: control.id, pageId: PAGE_ID, label: control.name, provisional: false },
    },
  ]);
  const doc: DocNode = { type: 'doc', content: [{ type: 'paragraph', content: markerContent }] };
  const setup = activeSession.executeAll([
    { type: 'page.create', id: PAGE_ID, parentId: null, title: 'Scalar controls', now: 1 },
    ...controls.map((control) => ({ type: 'page.control.configure' as const, id: PAGE_ID, control, now: 2 })),
    { type: 'page.setDoc', id: PAGE_ID, doc, now: 2 },
  ]);
  if (!setup.ok) throw new Error(setup.error);

  coordinator = registerPageEditorCoordinator(
    activeSession,
    PAGE_ID,
    activeSession.getState().docs[PAGE_ID]!,
    true,
    () => {},
  );
  activeEditor = new Editor({
    element: document.createElement('div'),
    content: activeSession.getState().docs[PAGE_ID],
    extensions: [
      StarterKit,
      NamedControl.configure({
        hostPageId: PAGE_ID,
        hostSession: activeSession,
        hostSessionGeneration: getWorkspaceSessionGeneration(),
      }),
      coordinator.extension,
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(activeEditor);
  coordinator.ready();
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root!.render(createElement(EditorContent, { editor: activeEditor! })));

  expect(input(host, 'Contact').type).toBe('email');
  expect(input(host, 'Amount').type).toBe('text');
  expect(input(host, 'Amount').inputMode).toBe('decimal');
  expect(input(host, 'Range').type).toBe('range');
  expect(input(host, 'Range').getAttribute('step')).toBe('any');
  expect(input(host, 'Complete').type).toBe('checkbox');
  expect(input(host, 'Due date').type).toBe('date');

  await act(async () => {
    input(host, 'Range')
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-action')
      ?.click();
  });
  const rangePopover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!rangePopover) throw new Error('The slider settings did not open.');
  const rangeFields = rangePopover.querySelectorAll<HTMLInputElement>('input');
  await act(async () => {
    nativeInputValue(rangeFields[2]!, '101');
    nativeInputValue(rangeFields[3]!, '');
  });
  await act(async () => {
    [...rangePopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Save')
      ?.click();
  });
  expect(controlValue('range')).toBe(12.5);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'range'),
  ).toMatchObject({ value: 12.5, defaultValue: null, format: { min: 2, max: 20 } });
  expect(rangePopover.textContent).toContain(t('controls.invalidValue'));
  await act(async () => {
    [...rangePopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Cancel')
      ?.click();
  });

  const contact = input(host, 'Contact');
  await act(async () => typeByCharacter(contact, 'g'));
  expect(contact.value).toBe('g');
  expect(controlValue('contact')).toBe('ada@example.com');
  expect(contact.getAttribute('aria-invalid')).toBe('true');
  expect(host.textContent).toContain(t('controls.invalidEmail'));
  await act(async () => contact.dispatchEvent(new Event('blur')));
  await act(async () =>
    contact.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(contact.value).toBe('g');
  expect(controlValue('contact')).toBe('ada@example.com');

  await act(async () => {
    activeEditor!.commands.insertContentAt(1, 'note ');
    expect(coordinator!.commit()).toBe(true);
  });
  expect(contact.value).toBe('ada@example.com');
  expect(contact.getAttribute('aria-invalid')).not.toBe('true');
  await act(async () => typeByCharacter(contact, 'g'));
  expect(contact.value).toBe('g');
  expect(controlValue('contact')).toBe('ada@example.com');

  await act(async () => {
    const changed = run({
      type: 'page.control.setValue',
      id: PAGE_ID,
      controlId: 'contact',
      value: 'server@example.com',
      now: 3,
    });
    expect(changed.ok).toBe(true);
  });
  expect(contact.value).toBe('server@example.com');
  let workspaceUndo = false;
  await act(async () => {
    workspaceUndo = stepProperties('undo');
  });
  expect(workspaceUndo).toBe(true);
  expect(contact.value).toBe('ada@example.com');
  let workspaceRedo = false;
  await act(async () => {
    workspaceRedo = stepProperties('redo');
  });
  expect(workspaceRedo).toBe(true);
  expect(contact.value).toBe('server@example.com');

  const amount = input(host, 'Amount');
  await act(async () => typeByCharacter(amount, '2'));
  expect(amount.value).toBe('2');
  expect(controlValue('amount')).toBe(12);
  expect(amount.getAttribute('aria-invalid')).toBe('true');
  expect(host.textContent).toContain(t('controls.invalidValue'));
  await act(async () => typeByCharacter(amount, '25'));
  expect(amount.value).toBe('25');
  expect(controlValue('amount')).toBe(25);
  await act(async () => nativeInputValue(amount, '10'));
  await act(async () => {
    const reconfigured = run({
      type: 'page.control.configure',
      id: PAGE_ID,
      control: { ...controls[1]!, value: 10, defaultValue: 3, format: { min: 0, max: 10, step: 0.5 } },
      now: 6,
    });
    expect(reconfigured.ok).toBe(true);
  });
  await act(async () => nativeInputValue(amount, '4.5'));

  await act(async () => {
    nativeInputValue(input(host, 'Contact'), 'grace@example.com');
    nativeInputValue(input(host, 'Range'), '18.5');
    input(host, 'Complete').click();
    nativeInputValue(input(host, 'Due date'), '2026-12-08');
  });
  expect(controls.map(({ id }) => controlValue(id))).toEqual([
    'grace@example.com',
    4.5,
    18.5,
    true,
    '2026-12-08',
  ]);

  await act(async () => nativeInputValue(input(host, 'Contact'), 'invalid-email'));
  expect(input(host, 'Contact').value).toBe('invalid-email');
  expect(controlValue('contact')).toBe('grace@example.com');
  await act(async () => {
    const removed = run({ type: 'page.control.delete', id: PAGE_ID, controlId: 'contact', now: 4 });
    expect(removed.ok).toBe(true);
  });
  expect(host.querySelector('input[aria-label="Contact"]')).toBeNull();
  await act(async () => {
    const restored = run({
      type: 'page.control.configure',
      id: PAGE_ID,
      control: { ...controls[0]!, value: '', defaultValue: 'new@example.com' },
      now: 5,
    });
    expect(restored.ok).toBe(true);
  });
  expect(input(host, 'Contact').value).toBe('');
  await act(async () => nativeInputValue(input(host, 'Contact'), 'grace@example.com'));

  await act(async () => {
    input(host, 'Amount')
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-history')
      ?.click();
  });
  expect(controlValue('amount')).toBeNull();
  workspaceUndo = false;
  await act(async () => {
    workspaceUndo = stepProperties('undo');
  });
  expect(workspaceUndo).toBe(true);
  expect(controlValue('amount')).toBe(4.5);
  workspaceRedo = false;
  await act(async () => {
    workspaceRedo = stepProperties('redo');
  });
  expect(workspaceRedo).toBe(true);
  expect(controlValue('amount')).toBeNull();
  await act(async () => {
    input(host, 'Amount')
      .closest('.named-control-line')
      ?.querySelectorAll<HTMLButtonElement>('.named-control-history')[1]
      ?.click();
  });
  expect(controlValue('amount')).toBe(3);

  await act(async () => {
    input(host, 'Amount')
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-action')
      ?.click();
  });
  const popover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!popover) throw new Error('The numeric control settings did not open.');
  const fields = popover.querySelectorAll<HTMLInputElement>('input');
  await act(async () => {
    nativeInputValue(fields[0]!, 'Budget');
    nativeInputValue(fields[1]!, '3.5');
  });
  await act(async () => {
    const save = [...popover.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Save',
    );
    save?.click();
  });
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'amount'),
  ).toMatchObject({
    name: 'Budget',
    value: 3,
    defaultValue: 3.5,
    format: { min: 0, max: 10, step: 0.5 },
  });
  let settingsUndo = false;
  await act(async () => {
    settingsUndo = stepNamedControlHistory(activeEditor!, 'undo');
  });
  expect(settingsUndo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'amount'),
  ).toMatchObject({
    name: 'Amount',
    value: 3,
    defaultValue: 3,
  });
  let settingsRedo = false;
  await act(async () => {
    settingsRedo = stepNamedControlHistory(activeEditor!, 'redo');
  });
  expect(settingsRedo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'amount'),
  ).toMatchObject({
    name: 'Budget',
    value: 3,
    defaultValue: 3.5,
  });
});

it('keeps option and relation IDs stable across edits, defaults, clear, reset, undo and protected removal', async () => {
  const vault = new MemoryVault();
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), {
    delayMs: 0,
  });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  clearPropertyHistory();

  const controls: NamedControlDef[] = [
    {
      id: 'status',
      name: 'Status',
      type: 'select',
      options: [
        { id: 'ready-id', name: 'Ready', color: 'green' },
        { id: 'later-id', name: 'Later', color: 'blue' },
      ],
      value: 'later-id',
      defaultValue: 'ready-id',
    },
    {
      id: 'labels',
      name: 'Labels',
      type: 'multiSelect',
      options: [
        { id: 'label-a-id', name: 'Label A', color: 'purple' },
        { id: 'label-b-id', name: 'Label B', color: 'orange' },
      ],
      value: ['label-a-id', 'label-b-id'],
      defaultValue: ['label-a-id'],
    },
    {
      id: 'related-one',
      name: 'Related record',
      type: 'relation',
      relation: { targetDatabaseId: 'target-table', multiple: false },
      value: 'target-row-b',
      defaultValue: 'target-row-a',
    },
    {
      id: 'related-many',
      name: 'Related records',
      type: 'relation',
      relation: { targetDatabaseId: 'target-table', multiple: true },
      value: ['target-row-b'],
      defaultValue: ['target-row-a'],
    },
  ];
  const markerContent: DocNode[] = controls.flatMap((control, index): DocNode[] => [
    ...(index > 0 ? [{ type: 'text', text: ' ' }] : []),
    {
      type: 'namedControl',
      attrs: { controlId: control.id, pageId: PAGE_ID, label: control.name, provisional: false },
    },
  ]);
  const commands: Command[] = [
    {
      type: 'page.create',
      id: 'target-table',
      parentId: null,
      title: 'Target table',
      kind: 'database',
      database: { properties: [], views: [] },
      now: 1,
    },
    {
      type: 'page.create',
      id: 'target-table-homonym',
      parentId: null,
      title: 'Target table',
      kind: 'database',
      database: { properties: [], views: [] },
      now: 1,
    },
    { type: 'page.create', id: 'target-row-a', parentId: 'target-table', title: 'Same title', now: 1 },
    { type: 'page.create', id: 'target-row-b', parentId: 'target-table', title: 'Same title', now: 1 },
    { type: 'page.create', id: PAGE_ID, parentId: null, title: 'Choices and relations', now: 1 },
    ...controls.map((control) => ({ type: 'page.control.configure' as const, id: PAGE_ID, control, now: 2 })),
    {
      type: 'page.setDoc',
      id: PAGE_ID,
      doc: { type: 'doc', content: [{ type: 'paragraph', content: markerContent }] },
      now: 2,
    },
  ];
  const setup = activeSession.executeAll(commands);
  if (!setup.ok) throw new Error(setup.error);

  coordinator = registerPageEditorCoordinator(
    activeSession,
    PAGE_ID,
    activeSession.getState().docs[PAGE_ID]!,
    true,
    () => {},
  );
  activeEditor = new Editor({
    element: document.createElement('div'),
    content: activeSession.getState().docs[PAGE_ID],
    extensions: [
      StarterKit,
      NamedControl.configure({
        hostPageId: PAGE_ID,
        hostSession: activeSession,
        hostSessionGeneration: getWorkspaceSessionGeneration(),
      }),
      coordinator.extension,
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(activeEditor);
  coordinator.ready();
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root!.render(createElement(EditorContent, { editor: activeEditor! })));

  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Status"]');
  if (!select) throw new Error('The single choice control did not render.');
  await act(async () => nativeSelectValue(select, ''));
  expect(controlValue('status')).toBeNull();
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'status')
      ?.defaultValue,
  ).toBe('ready-id');

  const labelA = [...host.querySelectorAll<HTMLLabelElement>('.named-control-current-choices label')].find(
    (candidate) => candidate.textContent?.includes('Label A'),
  );
  const labelACheckbox = labelA?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!labelACheckbox) throw new Error('The multi-select option checkbox did not render.');
  await act(async () => labelACheckbox.click());
  expect(controlValue('labels')).toEqual(['label-b-id']);
  labelACheckbox.focus();
  expect(document.activeElement).toBe(labelACheckbox);
  const unsubscribeUndoFailure = activeSession.subscribe(() => {
    throw new Error('listener failure after accepting multi-select Undo');
  });
  try {
    await act(async () => undoRedo('undo'));
  } finally {
    unsubscribeUndoFailure();
  }
  expect(controlValue('labels')).toEqual(['label-a-id', 'label-b-id']);
  await act(async () => undoRedo('redo'));
  expect(controlValue('labels')).toEqual(['label-b-id']);

  const labelsLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('[aria-label="Labels"]'),
  );
  const historyButtons = labelsLine?.querySelectorAll<HTMLButtonElement>('.named-control-history');
  await act(async () => historyButtons?.[0]?.click());
  expect(controlValue('labels')).toBeNull();
  let undone = false;
  await act(async () => {
    undone = stepProperties('undo');
  });
  expect(undone).toBe(true);
  expect(controlValue('labels')).toEqual(['label-b-id']);
  await act(async () => historyButtons?.[1]?.click());
  expect(controlValue('labels')).toEqual(['label-a-id']);

  const labelsSettingsLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('[aria-label="Labels"]'),
  );
  await act(async () => {
    labelsSettingsLine?.querySelector<HTMLButtonElement>('.named-control-action')?.click();
  });
  const labelsPopover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!labelsPopover) throw new Error('The multi-select settings did not open.');
  const defaultLabelB = [
    ...labelsPopover.querySelectorAll<HTMLLabelElement>('.named-control-choice-list label'),
  ].find((candidate) => candidate.textContent?.includes('Label B'));
  const defaultLabelBCheckbox = defaultLabelB?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!defaultLabelBCheckbox) throw new Error('The multi-select default option did not render.');
  await act(async () => defaultLabelBCheckbox.click());
  await act(async () => {
    [...labelsPopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels'),
  ).toMatchObject({
    value: ['label-a-id'],
    defaultValue: ['label-a-id', 'label-b-id'],
  });
  let settingsUndo = false;
  await act(async () => {
    settingsUndo = stepNamedControlHistory(activeEditor!, 'undo');
  });
  expect(settingsUndo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels'),
  ).toMatchObject({
    value: ['label-a-id'],
    defaultValue: ['label-a-id'],
  });
  let settingsRedo = false;
  await act(async () => {
    settingsRedo = stepNamedControlHistory(activeEditor!, 'redo');
  });
  expect(settingsRedo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels'),
  ).toMatchObject({
    value: ['label-a-id'],
    defaultValue: ['label-a-id', 'label-b-id'],
  });

  const labelsLineForRemoval = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('[aria-label="Labels"]'),
  );
  await act(async () => {
    labelsLineForRemoval?.querySelector<HTMLButtonElement>('.named-control-action')?.click();
  });
  const removalPopover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!removalPopover) throw new Error('The multi-select option settings did not open.');
  const removeLabelA = removalPopover.querySelector<HTMLButtonElement>(
    `button[aria-label="${t('controls.removeOption', { name: 'Label A' })}"]`,
  );
  if (!removeLabelA) throw new Error('The in-use option removal action did not render.');
  await act(async () => removeLabelA.click());
  await act(async () => {
    [...removalPopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(removalPopover.textContent).toContain(t('controls.optionResolutionRequired', { name: 'Label A' }));
  const resolveCurrent = removalPopover.querySelector<HTMLSelectElement>(
    `.named-control-option-resolution select[aria-label="${t('controls.currentValue')}"]`,
  );
  const resolveDefault = removalPopover.querySelector<HTMLSelectElement>(
    `.named-control-option-resolution select[aria-label="${t('controls.defaultValue')}"]`,
  );
  if (!resolveCurrent || !resolveDefault)
    throw new Error('Separate current and default resolutions did not render.');
  await act(async () => nativeSelectValue(resolveCurrent, 'label-b-id'));
  await act(async () => nativeSelectValue(resolveDefault, '$clear'));
  await act(async () => {
    [...removalPopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  const resolvedLabels = activeSession
    .getState()
    .pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels');
  expect(resolvedLabels).toMatchObject({ value: ['label-b-id'], defaultValue: null });
  expect(resolvedLabels?.options).toEqual([{ id: 'label-b-id', name: 'Label B', color: 'orange' }]);
  let removalUndo = false;
  await act(async () => {
    removalUndo = stepNamedControlHistory(activeEditor!, 'undo');
  });
  expect(removalUndo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels'),
  ).toMatchObject({
    value: ['label-a-id'],
    defaultValue: ['label-a-id', 'label-b-id'],
    options: [
      { id: 'label-a-id', name: 'Label A' },
      { id: 'label-b-id', name: 'Label B' },
    ],
  });
  let removalRedo = false;
  await act(async () => {
    removalRedo = stepNamedControlHistory(activeEditor!, 'redo');
  });
  expect(removalRedo).toBe(true);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'labels'),
  ).toMatchObject({
    value: ['label-b-id'],
    defaultValue: null,
    options: [{ id: 'label-b-id', name: 'Label B' }],
  });

  const relatedOneLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('select[aria-label="Related record"]'),
  );
  await act(async () => relatedOneLine?.querySelector<HTMLButtonElement>('.named-control-action')?.click());
  const relationSettings = host.querySelector<HTMLElement>('.named-control-popover');
  const tablePicker = relationSettings?.querySelector<HTMLSelectElement>(
    `select[aria-label="${t('controls.relationTable')}"]`,
  );
  if (!relationSettings || !tablePicker) throw new Error('The relation table picker did not open.');
  expect(tablePicker.value).toBe('target-table');
  expect([...tablePicker.options].find((option) => option.value === 'target-table')?.textContent).toContain(
    'target-table',
  );
  expect(
    [...tablePicker.options].find((option) => option.value === 'target-table-homonym')?.textContent,
  ).toContain('target-table-homonym');
  await act(async () => {
    [...relationSettings.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.cancel'))
      ?.click();
  });

  const singleRelation = host.querySelector<HTMLSelectElement>('select[aria-label="Related record"]');
  if (!singleRelation) throw new Error('The single relation control did not render.');
  await act(async () => nativeSelectValue(singleRelation, ''));
  expect(controlValue('related-one')).toBeNull();
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'related-one')
      ?.defaultValue,
  ).toBe('target-row-a');

  const relatedChecks = host.querySelectorAll<HTMLInputElement>(
    '.named-control-current-choices[aria-label="Related records"] input[type="checkbox"]',
  );
  expect([...relatedChecks].filter((checkbox) => checkbox.checked)).toHaveLength(1);
  expect(controlValue('related-many')).toEqual(['target-row-b']);
  const relatedGroup = host.querySelector<HTMLElement>(
    '.named-control-current-choices[aria-label="Related records"]',
  );
  const relationLabels = [...(relatedGroup?.querySelectorAll<HTMLLabelElement>('label') ?? [])];
  expect(relationLabels.map((candidate) => candidate.textContent)).toEqual([
    expect.stringContaining('target-row-a'),
    expect.stringContaining('target-row-b'),
  ]);
  const relationA = relationLabels[0]?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!relationA) throw new Error('The relation row picker did not render.');
  await act(async () => relationA.click());
  expect(controlValue('related-many')).toEqual(['target-row-b', 'target-row-a']);
  relationA.focus();
  expect(document.activeElement).toBe(relationA);
  await act(async () => undoRedo('undo'));
  expect(controlValue('related-many')).toEqual(['target-row-b']);
  await act(async () => undoRedo('redo'));
  expect(controlValue('related-many')).toEqual(['target-row-b', 'target-row-a']);

  await act(async () => {
    const trashed = run({ type: 'page.trash', id: 'target-row-a', now: 10 });
    expect(trashed.ok).toBe(true);
  });
  const relatedManyLine = host.querySelector<HTMLElement>(
    '.named-control-line:has(.named-control-current-choices[aria-label="Related records"])',
  );
  await act(async () => {
    relatedManyLine?.querySelectorAll<HTMLButtonElement>('.named-control-history')[1]?.click();
  });
  expect(controlValue('related-many')).toEqual(['target-row-b', 'target-row-a']);
  expect(relatedManyLine?.textContent).toContain(t('controls.resetUnavailable'));
  const relationGroupAfterTrash = host.querySelector<HTMLElement>(
    '.named-control-current-choices[aria-label="Related records"]',
  );
  const unavailableRowLabel = [
    ...(relationGroupAfterTrash?.querySelectorAll<HTMLLabelElement>('label') ?? []),
  ].find((candidate) => candidate.textContent?.includes('target-row-a'));
  const unavailableRowCheckbox =
    unavailableRowLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!unavailableRowCheckbox) throw new Error('The trashed relation row was not shown as unavailable.');
  await act(async () => unavailableRowCheckbox.click());
  expect(controlValue('related-many')).toEqual(['target-row-b']);
  const remainingRowCheckbox =
    relationGroupAfterTrash?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!remainingRowCheckbox)
    throw new Error('The available relation row disappeared after clearing the trashed ID.');
  remainingRowCheckbox.focus();
  expect(document.activeElement).toBe(remainingRowCheckbox);
  const normalRestore = run({
    type: 'page.control.setValue',
    id: PAGE_ID,
    controlId: 'related-many',
    value: ['target-row-b', 'target-row-a'],
    now: 11,
  });
  expect(normalRestore.ok).toBe(false);
  expect(controlValue('related-many')).toEqual(['target-row-b']);
  await act(async () => undoRedo('undo'));
  expect(controlValue('related-many')).toEqual(['target-row-b', 'target-row-a']);

  const statusLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('select[aria-label="Status"]'),
  );
  await act(async () => {
    statusLine?.querySelector<HTMLButtonElement>('.named-control-action')?.click();
  });
  const popover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!popover) throw new Error('The choice settings did not open.');
  const savedBeforeRemoval = activeSession
    .getState()
    .pages[PAGE_ID]!.controls?.find((control) => control.id === 'status');
  const removeReady = popover.querySelector<HTMLButtonElement>(
    `button[aria-label="${t('controls.removeOption', { name: 'Ready' })}"]`,
  );
  if (!removeReady) throw new Error('The option removal action did not render.');
  await act(async () => removeReady.click());
  await act(async () => {
    [...popover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(popover.textContent).toContain(t('controls.optionResolutionRequired', { name: 'Ready' }));
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((control) => control.id === 'status'),
  ).toEqual(savedBeforeRemoval);
  const statusDefaultResolution = popover.querySelector<HTMLSelectElement>(
    `.named-control-option-resolution select[aria-label="${t('controls.defaultValue')}"]`,
  );
  if (!statusDefaultResolution) throw new Error('The default value did not get its own resolution.');
  await act(async () => nativeSelectValue(statusDefaultResolution, 'later-id'));
  await act(async () => {
    [...popover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  const resolvedStatus = activeSession
    .getState()
    .pages[PAGE_ID]!.controls?.find((control) => control.id === 'status');
  expect(resolvedStatus).toMatchObject({ value: null, defaultValue: 'later-id' });
  expect(resolvedStatus?.options).toEqual([{ id: 'later-id', name: 'Later', color: 'blue' }]);

  const statusLineAgain = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('select[aria-label="Status"]'),
  );
  await act(async () => {
    statusLineAgain?.querySelector<HTMLButtonElement>('.named-control-action')?.click();
  });
  const optionPopover = host.querySelector<HTMLElement>('.named-control-popover');
  if (!optionPopover) throw new Error('The choice settings did not reopen.');
  const laterName = [
    ...optionPopover.querySelectorAll<HTMLInputElement>('.named-control-option-row input'),
  ].find((candidate) => candidate.value === 'Later');
  if (!laterName) throw new Error('The remapped option identity did not reopen.');
  await act(async () => nativeInputValue(laterName, 'Ready'));
  await act(async () => {
    [...optionPopover.querySelectorAll<HTMLButtonElement>('.named-control-option-editor > button')]
      .find((button) => button.textContent === t('controls.addOption'))
      ?.click();
  });
  const addedOptionName = [
    ...optionPopover.querySelectorAll<HTMLInputElement>('.named-control-option-row input'),
  ].at(-1);
  if (!addedOptionName) throw new Error('The new choice did not render.');
  await act(async () => nativeInputValue(addedOptionName, 'On hold'));
  await act(async () => {
    [...optionPopover.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  const savedOptionsControl = activeSession
    .getState()
    .pages[PAGE_ID]!.controls?.find((control) => control.id === 'status');
  expect(savedOptionsControl?.options?.[0]).toEqual({ id: 'later-id', name: 'Ready', color: 'blue' });
  expect(savedOptionsControl?.options?.[1]).toMatchObject({ name: 'On hold', color: 'gray' });
  expect(savedOptionsControl?.options?.[1]?.id).not.toBe('ready-id');
  expect(savedOptionsControl).toMatchObject({ value: null, defaultValue: 'later-id' });
});

it('edits scale and progress controls and reopens an applied date preset with frozen ISO bounds', async () => {
  const vault = new MemoryVault();
  const opened = await WorkspaceSession.open(new VaultRepository(vault, () => 'generated'), { delayMs: 0 });
  if (!opened.ok) throw new Error(opened.error);
  activeSession = opened.value;
  setSession(activeSession);
  clearPropertyHistory();
  const controls: NamedControlDef[] = [
    {
      id: 'rating',
      name: 'Rating',
      type: 'scale',
      value: 4,
      defaultValue: 2,
      format: { min: 1, max: 5, step: 1, scaleIcon: 'star', color: 'blue', showValue: true },
    },
    {
      id: 'completion',
      name: 'Completion',
      type: 'progress',
      value: 0,
      defaultValue: 10,
      format: { min: 0, max: 100, step: 1, color: 'green', showValue: true },
    },
    {
      id: 'hidden-rating',
      name: 'Hidden rating',
      type: 'scale',
      value: 3,
      defaultValue: 1,
      format: { min: 1, max: 5, step: 1, scaleIcon: 'number', color: 'blue', showValue: false },
    },
    {
      id: 'hidden-progress',
      name: 'Hidden progress',
      type: 'progress',
      value: 25,
      defaultValue: 0,
      format: { min: 0, max: 100, step: 5, color: 'purple', showValue: false },
    },
    {
      id: 'window',
      name: 'Window',
      type: 'dateRange',
      value: ['2026-10-01', '2026-10-07'],
      defaultValue: ['2026-11-01', '2026-11-30'],
    },
  ];
  const markers: DocNode[] = controls.map((control) => ({
    type: 'namedControl',
    attrs: { controlId: control.id, pageId: PAGE_ID, label: control.name, provisional: false },
  }));
  const setup = activeSession.executeAll([
    { type: 'page.create', id: PAGE_ID, parentId: null, title: 'Bounded controls', now: 1 },
    ...controls.map((control) => ({ type: 'page.control.configure' as const, id: PAGE_ID, control, now: 2 })),
    {
      type: 'page.setDoc',
      id: PAGE_ID,
      doc: { type: 'doc', content: [{ type: 'paragraph', content: markers }] },
      now: 2,
    },
  ]);
  if (!setup.ok) throw new Error(setup.error);
  coordinator = registerPageEditorCoordinator(
    activeSession,
    PAGE_ID,
    activeSession.getState().docs[PAGE_ID]!,
    true,
    () => {},
  );
  activeEditor = new Editor({
    element: document.createElement('div'),
    content: activeSession.getState().docs[PAGE_ID],
    extensions: [
      StarterKit,
      NamedControl.configure({ hostPageId: PAGE_ID, hostSession: activeSession }),
      coordinator.extension,
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(activeEditor);
  coordinator.ready();
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root!.render(createElement(EditorContent, { editor: activeEditor! })));

  expect(input(host, 'Rating').type).toBe('range');
  expect(input(host, 'Rating').getAttribute('aria-valuetext')).toContain('4');
  expect(host.querySelector('.named-control-scale-display')?.textContent).toContain('4');
  expect(input(host, 'Completion').type).toBe('range');
  expect(host.querySelector('.named-control-progress-display progress')).not.toBeNull();
  const scaleLegend = host.querySelector<HTMLElement>('.named-control-scale .named-control-range-legend');
  expect(scaleLegend?.textContent).toContain(t('controls.minimum'));
  expect(scaleLegend?.textContent).toContain('1');
  expect(scaleLegend?.textContent).toContain(t('controls.maximum'));
  expect(scaleLegend?.textContent).toContain('5');
  expect(scaleLegend?.getAttribute('aria-hidden')).not.toBe('true');
  const progressLegend = host.querySelector<HTMLElement>(
    '.named-control-progress .named-control-range-legend',
  );
  expect(progressLegend?.textContent).toContain(t('controls.minimum'));
  expect(progressLegend?.textContent).toContain('0');
  expect(progressLegend?.textContent).toContain(t('controls.maximum'));
  expect(progressLegend?.textContent).toContain('100');
  expect(host.querySelectorAll('.named-control-date-range input[type="date"]')).toHaveLength(2);
  const hiddenRatingLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find(
    (line) => line.querySelector('.named-control-name')?.textContent === 'Hidden rating',
  );
  const hiddenProgressLine = [...host.querySelectorAll<HTMLElement>('.named-control-line')].find(
    (line) => line.querySelector('.named-control-name')?.textContent === 'Hidden progress',
  );
  if (!hiddenRatingLine || !hiddenProgressLine) throw new Error('The hidden-value controls did not render.');
  const hiddenRatingEditButton = hiddenRatingLine.querySelector<HTMLButtonElement>(
    '.named-control-bounded-edit',
  );
  const hiddenProgressEditButton = hiddenProgressLine.querySelector<HTMLButtonElement>(
    '.named-control-bounded-edit',
  );
  if (!hiddenRatingEditButton || !hiddenProgressEditButton)
    throw new Error('The on-demand numeric editing actions did not render.');
  expect(hiddenRatingLine.querySelector('.named-control-numeric-value')).toBeNull();
  expect(hiddenProgressLine.querySelector('.named-control-numeric-value')).toBeNull();
  expect(hiddenRatingLine.querySelector('.named-control-scale-display')?.textContent).toBe('');
  expect(hiddenRatingLine.querySelector('.named-control-scale-display')?.getAttribute('title')).toBeNull();
  expect(hiddenProgressLine.querySelector('.named-control-progress-display')?.textContent).toBe('');
  expect(hiddenRatingEditButton.getAttribute('aria-label')).toBe(
    t('controls.editValueForControl', { name: 'Hidden rating' }),
  );
  expect(hiddenProgressEditButton.getAttribute('aria-label')).toBe(
    t('controls.editValueForControl', { name: 'Hidden progress' }),
  );
  expect(hiddenRatingEditButton.getAttribute('aria-label')).not.toBe(
    hiddenProgressEditButton.getAttribute('aria-label'),
  );

  await act(async () => hiddenRatingEditButton.click());
  let hiddenRatingValueInput = hiddenRatingLine.querySelector<HTMLInputElement>(
    '.named-control-numeric-value',
  );
  if (!hiddenRatingValueInput) throw new Error('The hidden scale editor did not open.');
  expect(hiddenRatingValueInput.getAttribute('aria-label')).toBe(
    t('controls.valueForControl', { name: 'Hidden rating' }),
  );
  await act(async () => {
    [...hiddenRatingLine.querySelectorAll<HTMLButtonElement>('.named-control-history')]
      .find((button) => button.textContent === t('controls.clear'))
      ?.click();
  });
  expect(controlValue('hidden-rating')).toBeNull();
  hiddenRatingValueInput = hiddenRatingLine.querySelector<HTMLInputElement>('.named-control-numeric-value');
  if (!hiddenRatingValueInput) throw new Error('The hidden scale editor closed after clearing.');
  await act(async () => nativeInputValue(hiddenRatingValueInput, '1'));
  expect(controlValue('hidden-rating')).toBe(1);
  await act(async () =>
    hiddenRatingLine.querySelector<HTMLButtonElement>('.named-control-bounded-edit')?.click(),
  );
  expect(hiddenRatingLine.querySelector('.named-control-numeric-value')).toBeNull();

  await act(async () => hiddenProgressEditButton.click());
  let hiddenProgressValueInput = hiddenProgressLine.querySelector<HTMLInputElement>(
    '.named-control-numeric-value',
  );
  if (!hiddenProgressValueInput) throw new Error('The hidden progress editor did not open.');
  expect(hiddenProgressValueInput.getAttribute('aria-label')).toBe(
    t('controls.valueForControl', { name: 'Hidden progress' }),
  );
  await act(async () => {
    [...hiddenProgressLine.querySelectorAll<HTMLButtonElement>('.named-control-history')]
      .find((button) => button.textContent === t('controls.clear'))
      ?.click();
  });
  expect(controlValue('hidden-progress')).toBeNull();
  hiddenProgressValueInput = hiddenProgressLine.querySelector<HTMLInputElement>(
    '.named-control-numeric-value',
  );
  if (!hiddenProgressValueInput) throw new Error('The hidden progress editor closed after clearing.');
  await act(async () => nativeInputValue(hiddenProgressValueInput, '0'));
  expect(controlValue('hidden-progress')).toBe(0);
  await act(async () =>
    hiddenProgressLine.querySelector<HTMLButtonElement>('.named-control-bounded-edit')?.click(),
  );
  expect(hiddenProgressLine.querySelector('.named-control-numeric-value')).toBeNull();

  await act(async () => {
    input(host, 'Rating')
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-action')
      ?.click();
  });
  const ratingSettings = host.querySelector<HTMLElement>('.named-control-popover');
  if (!ratingSettings) throw new Error('The scale settings did not open.');
  const scaleMax = [...ratingSettings.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(
    (field) => field.closest('label')?.textContent?.includes(t('controls.maximum')),
  );
  const scaleDefault = [...ratingSettings.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(
    (field) => field.closest('label')?.textContent?.includes(t('controls.defaultValue')),
  );
  const scaleIcon = [...ratingSettings.querySelectorAll<HTMLSelectElement>('select')].find((field) =>
    field.closest('label')?.textContent?.includes(t('controls.scaleIcon')),
  );
  const scaleColor = [...ratingSettings.querySelectorAll<HTMLSelectElement>('select')].find((field) =>
    field.closest('label')?.textContent?.includes(t('controls.color')),
  );
  if (!scaleMax || !scaleDefault || !scaleIcon || !scaleColor)
    throw new Error('The scale configuration fields did not render.');
  await act(async () => {
    nativeInputValue(scaleMax, '10');
    nativeInputValue(scaleDefault, '3');
    nativeSelectValue(scaleIcon, 'number');
    nativeSelectValue(scaleColor, 'purple');
  });
  await act(async () => {
    [...ratingSettings.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((item) => item.id === 'rating'),
  ).toMatchObject({
    value: 4,
    defaultValue: 3,
    format: { min: 1, max: 10, step: 1, scaleIcon: 'number', color: 'purple' },
  });
  const ratingLine = input(host, 'Rating').closest('.named-control-line');
  await act(async () => {
    [...(ratingLine?.querySelectorAll<HTMLButtonElement>('.named-control-history') ?? [])]
      .find((button) => button.textContent === t('controls.clear'))
      ?.click();
  });
  expect(controlValue('rating')).toBeNull();
  const ratingValueInput = ratingLine?.querySelector<HTMLInputElement>('.named-control-numeric-value');
  if (!ratingValueInput) throw new Error('The scale numeric value input did not render.');
  await act(async () => nativeInputValue(ratingValueInput, '1'));
  expect(controlValue('rating')).toBe(1);

  await act(async () => {
    input(host, 'Completion')
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-action')
      ?.click();
  });
  const progressSettings = host.querySelector<HTMLElement>('.named-control-popover');
  if (!progressSettings) throw new Error('The progress settings did not open.');
  const progressMax = [...progressSettings.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(
    (field) => field.closest('label')?.textContent?.includes(t('controls.maximum')),
  );
  const progressStep = [...progressSettings.querySelectorAll<HTMLInputElement>('input[type="number"]')].find(
    (field) => field.closest('label')?.textContent?.includes(t('controls.step')),
  );
  const progressColor = [...progressSettings.querySelectorAll<HTMLSelectElement>('select')].find((field) =>
    field.closest('label')?.textContent?.includes(t('controls.color')),
  );
  if (!progressMax || !progressStep || !progressColor)
    throw new Error('The progress configuration fields did not render.');
  await act(async () => {
    nativeInputValue(progressMax, '200');
    nativeInputValue(progressStep, '2');
    nativeSelectValue(progressColor, 'purple');
  });
  await act(async () => {
    [...progressSettings.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((item) => item.id === 'completion'),
  ).toMatchObject({
    value: 0,
    defaultValue: 10,
    format: { min: 0, max: 200, step: 2, color: 'purple' },
  });

  await act(async () => nativeInputValue(input(host, 'Completion'), '40'));
  expect(controlValue('completion')).toBe(40);
  const completionLine = input(host, 'Completion').closest('.named-control-line');
  await act(async () => {
    [...(completionLine?.querySelectorAll<HTMLButtonElement>('.named-control-history') ?? [])]
      .find((button) => button.textContent === t('controls.reset'))
      ?.click();
  });
  expect(controlValue('completion')).toBe(10);
  await act(async () => {
    [...(completionLine?.querySelectorAll<HTMLButtonElement>('.named-control-history') ?? [])]
      .find((button) => button.textContent === t('controls.clear'))
      ?.click();
  });
  expect(controlValue('completion')).toBeNull();
  const completionValueInput = completionLine?.querySelector<HTMLInputElement>(
    '.named-control-numeric-value',
  );
  if (!completionValueInput) throw new Error('The progress numeric value input did not render.');
  await act(async () => nativeInputValue(completionValueInput, '0'));
  expect(controlValue('completion')).toBe(0);

  await act(async () => {
    input(host, t('controls.startDate'))
      .closest('.named-control-line')
      ?.querySelector<HTMLButtonElement>('.named-control-action')
      ?.click();
  });
  const dateRangeSettings = host.querySelector<HTMLElement>('.named-control-popover');
  if (!dateRangeSettings) throw new Error('The date range settings did not open.');
  const defaultRangeStart = dateRangeSettings.querySelector<HTMLInputElement>(
    `input[aria-label="${t('controls.startDate')}"]`,
  );
  const defaultRangeEnd = dateRangeSettings.querySelector<HTMLInputElement>(
    `input[aria-label="${t('controls.endDate')}"]`,
  );
  if (!defaultRangeStart || !defaultRangeEnd)
    throw new Error('The default date range fields did not render.');
  await act(async () => {
    nativeInputValue(defaultRangeStart, '2026-11-03');
    nativeInputValue(defaultRangeEnd, '2026-11-27');
  });
  await act(async () => {
    [...dateRangeSettings.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === t('controls.save'))
      ?.click();
  });
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((item) => item.id === 'window'),
  ).toMatchObject({
    value: ['2026-10-01', '2026-10-07'],
    defaultValue: ['2026-11-03', '2026-11-27'],
  });

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 7, 12));
  const rangePreset = host.querySelector<HTMLSelectElement>(
    `.named-control-date-range select[aria-label="${t('controls.dateRangePreset')}"]`,
  );
  if (!rangePreset) throw new Error('The date range preset picker did not render.');
  const expectedTodayAtA = dateRangeForPreset('today', new Date(2026, 11, 7, 12));
  await act(async () => nativeSelectValue(rangePreset, 'today'));
  expect(controlValue('window')).toEqual(expectedTodayAtA);
  expect(rangePreset.value).toBe('custom');
  vi.setSystemTime(new Date(2026, 11, 8, 12));
  const expectedTodayAtB = dateRangeForPreset('today', new Date(2026, 11, 8, 12));
  await act(async () => nativeSelectValue(rangePreset, 'today'));
  expect(controlValue('window')).toEqual(expectedTodayAtB);
  expect(rangePreset.value).toBe('custom');
  const expected = dateRangeForPreset('lastSevenDays', new Date(2026, 11, 8, 12));
  await act(async () => nativeSelectValue(rangePreset, 'lastSevenDays'));
  expect(controlValue('window')).toEqual(expected);
  expect(input(host, t('controls.startDate')).value).toBe(expected?.[0]);
  expect(input(host, t('controls.endDate')).value).toBe(expected?.[1]);
  expect(await activeSession.flush()).toBe(true);
  const pagePath = activeSession.pathOf(PAGE_ID);
  if (!pagePath) throw new Error('The synthetic note has no vault path.');
  const savedText = vault.text(pagePath);

  vi.setSystemTime(new Date(2027, 0, 15, 12));
  await act(async () => root!.unmount());
  root = null;
  coordinator?.dispose();
  coordinator = null;
  activeEditor?.destroy();
  activeEditor = null;
  await activeSession.close();
  activeSession = null;

  const reopened = await WorkspaceSession.open(new VaultRepository(vault, () => 'reopened'), { delayMs: 0 });
  if (!reopened.ok) throw new Error(reopened.error);
  activeSession = reopened.value;
  setSession(activeSession);
  expect(
    activeSession.getState().pages[PAGE_ID]!.controls?.find((item) => item.id === 'window')?.value,
  ).toEqual(expected);
  expect(await activeSession.flush()).toBe(true);
  expect(vault.text(pagePath)).toBe(savedText);

  coordinator = registerPageEditorCoordinator(
    activeSession,
    PAGE_ID,
    activeSession.getState().docs[PAGE_ID]!,
    true,
    () => {},
  );
  activeEditor = new Editor({
    element: document.createElement('div'),
    content: activeSession.getState().docs[PAGE_ID],
    extensions: [
      StarterKit,
      NamedControl.configure({ hostPageId: PAGE_ID, hostSession: activeSession }),
      coordinator.extension,
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(activeEditor);
  coordinator.ready();
  const reopenedHost = document.body.appendChild(document.createElement('div'));
  root = createRoot(reopenedHost);
  await act(async () => root!.render(createElement(EditorContent, { editor: activeEditor! })));
  expect(input(reopenedHost, t('controls.startDate')).value).toBe(expected?.[0]);
  expect(input(reopenedHost, t('controls.endDate')).value).toBe(expected?.[1]);
  const windowLine = [...reopenedHost.querySelectorAll<HTMLElement>('.named-control-line')].find((line) =>
    line.querySelector('.named-control-date-range'),
  );
  await act(async () => {
    [...(windowLine?.querySelectorAll<HTMLButtonElement>('.named-control-history') ?? [])]
      .find((button) => button.textContent === t('controls.reset'))
      ?.click();
  });
  expect(controlValue('window')).toEqual(['2026-11-03', '2026-11-27']);
  await act(async () => root!.unmount());
  root = null;
  coordinator?.dispose();
  coordinator = null;
  activeEditor?.destroy();
  activeEditor = null;
  coordinator = registerPageEditorCoordinator(
    activeSession,
    PAGE_ID,
    activeSession.getState().docs[PAGE_ID]!,
    false,
    () => {},
  );
  activeEditor = new Editor({
    element: document.createElement('div'),
    content: activeSession.getState().docs[PAGE_ID],
    editable: false,
    extensions: [
      StarterKit,
      NamedControl.configure({ hostPageId: PAGE_ID, hostSession: activeSession }),
      coordinator.extension,
    ],
    onUpdate: coordinator.handleUpdate,
  });
  coordinator.attach(activeEditor);
  coordinator.ready();
  const readOnlyHost = document.body.appendChild(document.createElement('div'));
  root = createRoot(readOnlyHost);
  await act(async () => root!.render(createElement(EditorContent, { editor: activeEditor! })));
  const reopenedHiddenRatingLine = [
    ...readOnlyHost.querySelectorAll<HTMLElement>('.named-control-line'),
  ].find((line) => line.querySelector('.named-control-name')?.textContent === 'Hidden rating');
  const reopenedHiddenProgressLine = [
    ...readOnlyHost.querySelectorAll<HTMLElement>('.named-control-line'),
  ].find((line) => line.querySelector('.named-control-name')?.textContent === 'Hidden progress');
  if (!reopenedHiddenRatingLine || !reopenedHiddenProgressLine)
    throw new Error('The hidden-value controls did not reopen.');
  expect(reopenedHiddenRatingLine.querySelector('.named-control-numeric-value')).toBeNull();
  expect(reopenedHiddenRatingLine.querySelector('input[type="range"]')).toBeNull();
  expect(reopenedHiddenRatingLine.querySelector('.named-control-bounded-edit')).toBeNull();
  expect(reopenedHiddenRatingLine.querySelector('.named-control-scale-display')?.textContent).toBe('');
  expect(
    reopenedHiddenRatingLine.querySelector('.named-control-scale-display')?.getAttribute('title'),
  ).toBeNull();
  const reopenedHiddenRatingLegend = reopenedHiddenRatingLine.querySelector('.named-control-range-legend');
  expect(reopenedHiddenRatingLegend?.textContent).toContain(t('controls.minimum'));
  expect(reopenedHiddenRatingLegend?.textContent).toContain('1');
  expect(reopenedHiddenRatingLegend?.textContent).toContain(t('controls.maximum'));
  expect(reopenedHiddenRatingLegend?.textContent).toContain('5');
  expect(reopenedHiddenProgressLine.querySelector('.named-control-numeric-value')).toBeNull();
  expect(reopenedHiddenProgressLine.querySelector('input[type="range"]')).toBeNull();
  expect(reopenedHiddenProgressLine.querySelector('.named-control-bounded-edit')).toBeNull();
  expect(reopenedHiddenProgressLine.querySelector('.named-control-progress-display')?.textContent).toBe('');
  const reopenedHiddenProgressLegend = reopenedHiddenProgressLine.querySelector(
    '.named-control-range-legend',
  );
  expect(reopenedHiddenProgressLegend?.textContent).toContain(t('controls.minimum'));
  expect(reopenedHiddenProgressLegend?.textContent).toContain('0');
  expect(reopenedHiddenProgressLegend?.textContent).toContain(t('controls.maximum'));
  expect(reopenedHiddenProgressLegend?.textContent).toContain('100');
});
