// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EditorContent } from '@tiptap/react';
import type { DocNode, NamedControlDef } from '../../core/model';
import { MemoryVault } from '../../storage/memoryVault';
import { WorkspaceSession } from '../../storage/session';
import { VaultRepository } from '../../storage/vaultRepository';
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
  document.body.innerHTML = '';
});

function nativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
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
