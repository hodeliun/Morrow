# E003-G64 (#377) — Edição pela Primeira Tecla, Composição IME e Confirmação Segura nas Grades

**Ticket:** `#377` — E003 · Editar célula pela primeira tecla com IME e confirmação segura  
**Grupo:** `E003-G64` (P1 · 2 pontos · Família `#200` · Especificação `#354` · Contrato `PAR-022`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#375` (`868d339`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Classificação de Tecla Inicial e Guardas IME Compartilhados (`src/app/dados/cellEditing.ts`)
- Mantém `cellEditStartKey(event)` para células de texto (aceitando teclas imprimíveis incluindo espaço, Unicode e `AltGraph`, e excluindo teclas de controle/navegação, atalhos com modificadores e estados de composição `Dead`/`Process`/`isComposing`/`keyCode === 229`).
- Adiciona `isImeComposingEvent(event, localComposing)` e `numberEditStartKey(event)` (reaproveitando `cellEditStartKey` para iniciar células numéricas apenas com `[0-9+\-.,]`, mantendo bloqueio de composição IME, atalhos e espaço/letras inválidas).

### 1.2 Origem `DatabaseView` / `TableView` (`src/app/components/database/PropertyValue.tsx`, `src/app/components/database/DatabaseView.tsx`)
- **`useCellButtonFocus` e `useImeComposition` (`PropertyValue.tsx`):**
  - Hooks locais compartilhados entre `NumberCell`, `DateTimeCell`, `DurationCell`, `WrappedText` e `DraftInput` (eliminando duplicação de lógica).
- **`NumberCell` (`PropertyValue.tsx`):**
  - Suporta edição pela primeira tecla numérica diretamente sobre o botão focado (`button.prop-number-display`), abrindo `<input type="number">` já preenchido com a tecla digitada sem exigir clique ou `Enter` prévio.
  - Suporta `compositionstart` / `compositionupdate` / `compositionend` e bloqueia `Enter` / `Escape` / `blur` durante composição IME ativa (`isImeComposingEvent`).
  - Confirma com `Enter` e `Ctrl+Enter` / `Cmd+Enter` devolvendo foco ao botão da célula; descarta com `Escape` sem gravar no disco devolvendo foco ao botão da célula; confirma ao perder foco (`blur`) para outro controle da mesma nota sem roubar o foco do controle de destino.
- **`DraftInput` e `WrappedText` (`PropertyValue.tsx`):**
  - Protegem `onKeyDown` e `onBlur` durante composição IME ativa (`compositionstart` / `compositionupdate` / `compositionend` / `isComposing` / `keyCode === 229`).
  - `DraftInput` confirma com `Enter` ou `Ctrl+Enter` / `Cmd+Enter` preservando o foco na célula da grade (quando não há `onDone`) e preservando integralmente a regra `#370` de `Shift+Enter` em células `text` sem `wrap`.
  - `WrappedText` insere quebra de linha com `Shift+Enter` sem confirmar prematuramente, confirma com `Enter` ou `Ctrl+Enter` / `Cmd+Enter` mantendo foco na célula, e descarta com `Escape` restaurando o valor anterior sem gravar no disco (evitando commit indevido no `blur`) e mantendo foco na célula.
- **`DatabaseView.tsx`:**
  - Protege o atalho de expansão de linha (`Shift+Enter` na `<tr>`) contra eventos durante composição IME (`!event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229`).

### 1.3 `PolarisDadosView` (`src/app/dados/mount.ts`)
- **Edição pela primeira tecla em texto e número (`renderEditButton` e `openCellEditor`):**
  - Estende o gatilho de primeira tecla no botão focado (`button[data-action="edit"]`) para células `number` (via `numberEditStartKey`) além de `text` (via `cellEditStartKey`), abrindo o rascunho já preenchido com o caractere digitado e mantendo recusa limpa para composição IME, células `readonly` e revisões obsoletas.
- **Composição IME e atalhos em `<textarea>` e `<input>` (`renderTextEditor` e `renderEditor`):**
  - Adiciona listeners `compositionstart`, `compositionupdate` e `compositionend` (sincronizando o valor final no término da composição) e guarda `isImeComposingEvent` no `keydown` de `<input>` (`number`, `date`, `datetime`, `duration`) e `<textarea>` (`text`).
  - `Ctrl+Enter` / `Cmd+Enter` em `<textarea>` e `Enter` / `Ctrl+Enter` / `Cmd+Enter` em `<input>` confirmam via `saveDraft({ preserveFocus: true, returnFocusToCell: true })`, retornando foco ao botão da célula na grade (generalizando `returnFocusToCell` para todos os rascunhos de célula em `saveDraft`).
  - `Enter` e `Shift+Enter` em `<textarea>` inserem quebra de linha sem confirmar prematuramente.
  - `Escape` em editores inline aciona `cancelDraft({ returnFocusToCell: true })`, descartando o rascunho local sem gravar em disco e restaurando o foco para a célula.
- **Confirmação segura em mudança de foco (`attachExternalBlurCommit`):**
  - Extrai helper compartilhado `attachExternalBlurCommit` aplicado em `renderTextEditor` e `renderEditor` (`number`, `date`, `datetime`, `duration`), confirmando ao sair para outro controle externo da mesma nota (após gesto de ponteiro e fora de composição IME) sem roubar foco do controle de destino e sem escrever desnecessariamente quando um campo numérico volta inalterado.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/app/dados/firstKeyImeEditing.e003.test.ts` (**3 testes**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Classificação unitária de teclas iniciais (`cellEditStartKey`, `numberEditStartKey`, `isImeComposingEvent`) para texto, número, modificadores, `AltGraph` e eventos IME (`Dead`, `Process`, `isComposing`, `keyCode: 229`).
  2. Fluxo integrado completo entre Origem (`DatabaseView`) e embed vinculado (`PolarisDadosView` via `PageEditor`) em nota com outros controles externos:
     - Primeira tecla em `number` e `text` (Origem e `PolarisDadosView`);
     - Composição IME (`compositionstart` → `compositionupdate` → `Enter`/`Escape` ignorados com `isComposing` e `keyCode === 229` → `compositionend` → confirmação limpa);
     - `Enter`, `Shift+Enter` (quebra de linha em `WrappedText` e `PolarisDadosView`, e preservação da regressão `#370` em célula `text` sem `wrap`), `Ctrl+Enter` em multilinha mantendo foco na célula, e `Escape` descartando sem gravar no disco e mantendo foco na célula;
     - Saída de foco (`blur`) para controles externos na mesma nota confirmando sem roubar foco;
     - Reabertura completa da `WorkspaceSession` e remontagem de Origem e `PolarisDadosView`, validando persistência exata (incluindo `\n` e texto IME), preservação de YAML desconhecido (comentários e âncoras) e integridade dos arquivos protegidos `#357`.
  3. Cobertura de `Cmd+Enter` (`metaKey`), `PolarisDadosView` em modo origem (sem `view`), confirmação por `blur` e proteção em modo `readonly` sem mutação de disco.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **67 arquivos de teste passados (67)**, **494 testes passados (494)**, 0 falhos, 0 pulados (incluindo os 3 testes de `src/app/dados/firstKeyImeEditing.e003.test.ts`).
- `npm run build:web` (`vite build` + `npm run build:mcp`): **PASS** (exit `0`; `4629` módulos transformados no renderer em `5.77s`; `470` módulos transformados no MCP em `206ms`, `dist-mcp/index.js` `2,003.35 kB` | gzip `551.17 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os fluxos de primeira tecla, eventos IME (`CompositionEvent`, `isComposing`, `keyCode === 229`), foco (`focus`/`focusout`) e atalhos foram verificados com `happy-dom`, `MemoryVault`, `VaultRepository` e `WorkspaceSession`, sem execução em janela real Electron/Tauri WebView2/WebKitGTK com IME real do sistema operacional.
2. **Input `type="number"` para sinal negativo/ponto isolado em alguns navegadores:** substituído nesta correção pós-revisão por `<input type="text" inputMode="decimal">` com parse estrito aceitando vírgula decimal única e caret posicionado ao fim na abertura por primeira tecla.
3. **Toolchain Rust (`rustc` / `cargo`):** não executada nesta entrega pois não houve alterações em `src-tauri/`.

---

## 5. Adendo Pós-Revisão (E003-G64 `#377` + `#380`)

- **`DatabaseView.tsx`:** `focusTableCell` passa a priorizar o controle disparador não-texto (`button.prop-number-display:not(:disabled)`, `button.date-field:not(:disabled)`, `button.prop-select:not(:disabled)`, `button[data-action="file-edit"]:not(:disabled)`, `input.prop-checkbox:not(:disabled)`) quando não há intervalo multi-célula ativo, mantendo foco no `<td>` para células `text`/`title`; no `onKeyDown` da `<table>`, quando `target === cell` recebe tecla de início de edição (`numberEditStartKey` / `cellEditStartKey`), o intervalo multi-célula é colapsado e o editor/controle da célula é acionado ou semeado (sem `preventDefault` em composição IME).
- **`PropertyValue.tsx` (`WrappedText` e `DraftInput`):** introduzido `draftRef` síncrono atualizado em toda mudança de rascunho e lido em `commit()`/`onBlur()`, eliminando a corrida `Escape` + `blur` no mesmo ciclo sem marcar `settled.current = true` quando `onDone` é `undefined`.
- **`mount.ts` (`attachExternalBlurCommit`):** restringida a guarda de `relatedTarget` para controles não-`<td>` (`!(next instanceof focusWindow.HTMLTableCellElement)`) ou para o próprio `<td>` pai (`next.contains(editor)`), permitindo commit e fechamento ao focar outro `<td>` da grade.
- **`cellEditing.ts`, `PropertyValue.tsx` e `mount.ts` (entrada numérica decimal):** `NumberCell` e `renderEditor` passam a usar `<input type="text" inputMode="decimal">` (caret ao fim na primeira tecla) e `parseDecimalNumberInput` / `parseFiniteNumber` aceitam vírgula decimal única (`+`, `-`, `.`, `,`), rejeitando múltiplos separadores ou texto inválido (`1,2,3`, `abc`).
- **Regressões adicionadas (`firstKeyImeEditing.e003.test.ts` — 6 testes):** corrida `Escape` + `blur` em `DraftInput`/`WrappedText` (`onDone={undefined}`), commit/fechamento em `blur` para outro `<td>` em `PolarisDadosView`, e prefixos `+`, `-`, `.`, `,` + vírgula decimal + rejeição de entradas inválidas em ambas as grades.
- **`npm run check` pós-adendo:** `typecheck` **PASS**, `lint` **PASS**, `vitest run` **68 arquivos / 502 testes PASS** (0 falhos, 0 pulados), `build:web` (`4630` módulos) + `build:mcp` (`470` módulos) **PASS** (exit `0`).
