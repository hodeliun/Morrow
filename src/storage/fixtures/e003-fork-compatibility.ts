// 100% synthetic Markdown fixtures covering Electron fork, Pilot 2.2,
// Morrow 2.3.0 native codecs, and future unsupported formats.

/** Synthetic editable Electron fork note with unknown YAML fields, IDs, aliases, types, and comments. */
export const E003_ELECTRON_EDITABLE_PATH = 'Legacy Electron Note.md';
export const E003_ELECTRON_EDITABLE = `---
# Legacy fork metadata comment
okfId: okf-note-101 # preserve fork identifier
sources: # source records
  - id: source-001
    title: Synthetic Source
    locator: https://example.test/source
anchor: &evidence
  id: evidence-001
  enabled: false
mirror: *evidence
typed: !!str 003 # keep explicit YAML type
nullable: null
disabled: false
zero: 0
---
# Legacy Electron Note

Neighbor paragraph before edit.

Preserved paragraph ^legacy-block-1
`;

/** Electron fork schema-12 database (persists database.displayPropertyId). */
export const E003_FORMAT12_DATABASE_PATH = 'Records 12.md';
export const E003_FORMAT12_ROW_PATH = 'Records 12/Widget.md';
export const E003_FORMAT12_DATABASE = `---
kind: database
database:
  displayPropertyId: name
  properties:
    - id: name
      name: Name
      type: text
  views: []
---
# Records 12
`;
export const E003_FORMAT12_ROW = `---
Name: Widget
---
Synthetic schema 12 row.
`;

/** Electron fork schema-13 database (persists titleAlias + displayPropertyId). */
export const E003_FORMAT13_DATABASE_PATH = 'Records 13.md';
export const E003_FORMAT13_ROW_PATH = 'Records 13/Widget.md';
export const E003_FORMAT13_DATABASE = `---
kind: database
database:
  titleAlias: Record
  displayPropertyId: name
  properties:
    - id: name
      name: Name
      type: text
  views: []
---
# Records 13
`;
export const E003_FORMAT13_ROW = `---
Name: Widget
---
Synthetic schema 13 row.
`;

/** Electron fork named-control inline marker. */
export const E003_PUBLISHED_NAMED_CONTROL_PATH = 'Named control.md';
export const E003_PUBLISHED_NAMED_CONTROL = `# Named control

<span data-morrow-control="year">Year</span>
`;

/** Synthetic Pilot 2.2 editable note carrying morrowNoteStyle and pilot metadata in YAML. */
export const E003_PILOT_22_EDITABLE_PATH = 'Pilot 2.2 Note.md';
export const E003_PILOT_22_EDITABLE = `---
# Pilot 2.2 metadata
pilotRevision: r42
morrowNoteStyle:
  font: serif
  fontSize: 19
  lineHeight: 1.8
  blockSpacing: 12
  width: wide
---
# Pilot 2.2 Note

Pilot paragraph to keep.

Neighbor paragraph in pilot note.
`;

/** Synthetic Pilot 2.2 Polaris Dados database and linked-view note (protected in 2.3.0 baseline). */
export const E003_PILOT_22_DATABASE_PATH = 'Pilot Dados.md';
export const E003_PILOT_22_ROW_PATH = 'Pilot Dados/Row One.md';
export const E003_PILOT_22_DATABASE = `---
kind: database
polarisDados:
  version: 1
  provider: polaris-dados
database:
  properties:
    - id: name
      name: Name
      type: text
  views:
    - id: table
      name: Table
      type: table
---
# Pilot Dados
`;
export const E003_PILOT_22_ROW = `---
Name: Row One
---
Synthetic Pilot 2.2 Polaris Dados row.
`;

export const E003_PILOT_22_LINKED_VIEW_PATH = 'Pilot Linked View.md';
export const E003_PILOT_22_LINKED_VIEW = `# Pilot Linked View

<!-- morrow:polaris-dados-view:v1:eyJ2ZXJzaW9uIjoxLCJ2aWV3SWQiOiJ0YWJsZSIsInNvdXJjZURhdGFiYXNlSWQiOiJkYi0xIiwidGl0bGUiOiJMaW5rZWQgdmlldyJ9 -->
`;

/** Native 2.3.0 notes exercising synced blocks, anchors, toggle headings, RTL, and Timeline/Form/Automations. */
export const E003_NATIVE_23_SOURCE_PATH = 'Native 2.3 Source.md';
export const E003_NATIVE_23_SOURCE = `---
tags: [native23, codecs]
customNoteId: note-23-src
---
# Native 2.3 Source

Neighboring paragraph to edit.

Shared synced summary ^sync-1

## Anchored Section

Section body text.

<details open>
<summary><h2>Toggle Heading 2.3</h2></summary>

Inside toggle heading body.

</details>

مرحبا بالعالم
`;

export const E003_NATIVE_23_REFERRER_PATH = 'Native 2.3 Referrer.md';
export const E003_NATIVE_23_REFERRER = `---
tags: [native23]
---
# Native 2.3 Referrer

Embedded synced block:

![[Native 2.3 Source#^sync-1]]

Section anchor link: [[Native 2.3 Source#Anchored Section]] and block link [[Native 2.3 Source#^sync-1]].
`;

export const E003_NATIVE_23_DATABASE_PATH = 'Projects 2.3.md';
export const E003_NATIVE_23_ROW_PATH = 'Projects 2.3/Task Alpha.md';
export const E003_NATIVE_23_DATABASE = `---
kind: database
database:
  properties:
    - id: status
      name: Status
      type: select
      options:
        - id: todo
          name: Todo
          color: gray
        - id: done
          name: Done
          color: green
    - id: start
      name: Start
      type: date
    - id: end
      name: End
      type: date
  views:
    - id: tbl
      name: Table
      type: table
      frozen: 1
      columns: [status, start, end]
    - id: tl
      name: Timeline
      type: timeline
      dateProp: start
      endProp: end
    - id: frm
      name: Form
      type: form
  automations:
    - id: auto-done
      when:
        prop: status
        value: done
      then:
        prop: end
        value: today
---
# Projects 2.3
`;
export const E003_NATIVE_23_ROW = `---
Status: Todo
Start: 2026-11-20
---
Synthetic 2.3.0 row.
`;

/** Synthetic future unsupported database and Markdown block marker. */
export const E003_FUTURE_DATABASE_PATH = 'Future records.md';
export const E003_FUTURE_ROW_PATH = 'Future records/Widget.md';
export const E003_FUTURE_DATABASE = `---
kind: database
database:
  futureTitleMode: display-name-v2
  properties:
    - id: name
      name: Name
      type: text
  views: []
---
# Future records
`;
export const E003_FUTURE_ROW = `---
Name: Widget
---
Synthetic future-format row.
`;

export const E003_FUTURE_MARKER_PATH = 'Future marker.md';
export const E003_FUTURE_MARKER = `# Future marker

<!-- morrow:future-block:v9:opaque -->
`;
