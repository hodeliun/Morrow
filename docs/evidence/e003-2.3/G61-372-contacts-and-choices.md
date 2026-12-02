# E003-G61 (#372) — Contatos, Texto Multilinha, Escolhas e Checkbox Tri-Estado em Banco e View Vinculada

**Ticket:** `#372` — E003 · Editar contatos e escolhas em banco e view vinculada  
**Grupo:** `E003-G61` (P1 · 3 pontos · Família `#197` · Especificação `#354` · Contratos `PAR-013`, `PAR-017`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#371` (`b4aa54e`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Contatos (`email`, `phone`, `url` com rótulo opcional) e Texto Multilinha (`PAR-013`)
- **`src/core/contacts.ts`:**
  - Novo helper puro compartilhado (`parseContactValue`, `formatContactStoredValue`, `contactHref`, `contactDisplayText`, `contactSearchableText`, `isContactPropType`).
  - Suporta valores simples da `2.3.0` (`https://...`, `ana@example.org`, `+55 (21) 99999-0000`) e formato com rótulo opcional `[rótulo](destino)` com balanceamento de parênteses na URL.
  - Gera links seguros (`https://`, `http://`, `mailto:`, `tel:` normalizado com `+` e dígitos) bloqueando esquemas inseguros (`javascript:`, `data:`, `file:`) e injeção de cabeçalhos em e-mail (`?`, `#`, quebras de linha).
- **`src/core/model.ts`, `src/core/vault/pageFile.ts`, `src/core/database.ts`, `src/core/propertyConversion.ts`, `src/core/polarisDadosView.ts`, `src/app/dados/linkedViewFilters.ts`, `src/app/components/database/formatCatalogs.ts`:**
  - Adiciona `'email'` e `'phone'` a `PropType` / `PROP_TYPES` (automaticamente aceitos em `migrations.ts` e `compatibility.ts`, mantendo os guardas `#357`).
  - `writeProperty` e `readProperty` em `pageFile.ts` preservam exatamente quebras de linha `\n`, espaços à esquerda/direita em `text` e formatação exata de `phone`, `email` e `url` sem `.trim()` destrutivo.
  - `database.ts` e `linkedViewFilters.ts` pesquisam e filtram por rótulo, destino e valor bruto de contatos (`contactSearchableText`), mantêm conversão sem perda para `text` e preservam ordem em `multiSelect`.
  - `propertyConversion.ts` valida prévia e conversão para `email`, `phone` e `url` com ou sem rótulo (`'invalid-email'`, `'invalid-phone'`).
  - `formatCatalogs.ts` e traduções (`en`/`pt`/`es`) tornam `email` e `phone` pesquisáveis na criação e conversão de propriedades (`#371`), compatíveis com `filterGroups` (`#367`) e `databaseDependencies.ts` (`#366`).
- **`src/app/platform/desktop.ts`, `src/app/platform/tauri.ts`, `src-tauri/src/lib.rs`:**
  - Amplia validação de abertura externa segura para permitir URIs `tel:` válidas (`tel:` + `+` opcional + dígitos ASCII) além de `http(s):` e `mailto:`.

### 1.2 Edição em Origem (`DatabaseView`) e View Vinculada (`PolarisDadosView`), Escolhas e Checkbox Tri-Estado (`PAR-017`)
- **`src/core/vault/pageFile.ts`:**
  - `readProperty` e `writeProperty` para `checkbox` tratam estritamente 3 estados: `true`, `false` e vazio (`null` quando `null`, `''` ou ausente) tanto no modo `preserveOptedInValue` quanto no modo legado, sem converter `false` em vazio nem vazio em `false`.
- **`src/storage/pilotDataHistory.ts`, `src/storage/session.ts`, `src/app/plugins/dataApi.ts`, `src/app/plugins/providerDataScope.ts`:**
  - Estende `WorkspaceSession.patchPilotDataCell`, `pilotDataHistoryChange`, `DataApi` (`patchContactCell`, `patchChoiceCell`, `patchCheckboxCell` aceitando `boolean | null`) e `providerDataScope.ts` para editar `email`, `phone`, `url`, `select`, `multiSelect` (validando IDs de opções e preservando a ordem exata selecionada) e checkbox tri-estado com undo/redo contextual na rota única de escrita.
- **`src/app/components/database/PropertyValue.tsx`, `BulkEdit.tsx`, `FormView.tsx`, `src/app/styles/features.css`:**
  - `CheckboxCell` exibe estado `indeterminate` para vazio (`data-checkbox-state="empty"`), `false` explícito (`data-checkbox-state="false"`) e `true` (`data-checkbox-state="true"`), com botão explícito `button[data-action="checkbox-clear"]` e `Backspace`/`Delete` para limpar para vazio.
  - `ContactCell` e `PropertyDisplay` renderizam links seguros (`mailto:`, `tel:`, `https://`) sem bloquear o botão de edição (`button[data-action="contact-edit"]`) e popover com campos separados de destino e rótulo opcional (`[data-contact-target]`, `[data-contact-label]`), além de `Clear`.
  - Mantém exatamente o comportamento `#370` de células `text` não-wrapped (`DraftInput` preserva foco e rascunho em `Shift+Enter`), enquanto colunas com `wrap` ou linhas expandidas usam `WrappedText` (`<textarea>`) preservando `\n` e espaços exatos.
  - `BulkEdit.tsx` e `FormView.tsx` passam a suportar `email` e `phone`.
- **`src/app/dados/mount.ts`, `src/app/dados/locale.ts`, `src/app/i18n/labels.ts`, `src/app/i18n/locales/{en,pt,es}.ts`:**
  - `PolarisDadosView` passa a permitir edição na tabela, lista e galeria para `url`, `email`, `phone` (`ContactDraft` com destino + rótulo), `select`, `multiSelect` (preservando ordem de escolha via cliques sequenciais) e checkbox tri-estado (incluindo `button[data-action="checkbox-clear"]`), renderizando links seguros e chips coloridos sincronizados em tempo real com a origem.
  - Traduções completas em `pt`, `en` e `es`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- **`src/app/dados/contactsAndChoices.e003.test.ts` (4 testes, `+4` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):**
  1. Parsing, formatação com/sem rótulo e validação segura de links (`https://`, `mailto:`, `tel:`, bloqueio de `javascript:`, `data:` e injeção em `mailto:`).
  2. Fluxo completo entre Origem (`DatabaseView`) e View Vinculada (`PolarisDadosView` em `PageEditor`): edição de texto multilinha (`\n` e espaços exatos), `email`, `url` com/sem rótulo, `phone` com rótulo, `select`, `multiSelect` preservando ordem `['tag-c', 'tag-a']` e checkbox tri-estado (`true` / `false` / vazio); persistência após `flush` + `close` + reabertura preservando comentários, âncoras, aliases YAML desconhecidos e arquivos protegidos `#357`.
  3. Regressões de `formatCatalogs` / busca de `email` e `phone`, `propertyConversion`, `filterGroups` (incluindo `empty` vs `is_false` no checkbox), `databaseDependencies`, `compatibility.ts` (`#357`) e i18n `pt`/`en`/`es`.
  4. Entrada multilinha com `Shift+Enter` sem commit prematuro e preservação de espaços, bloqueio de link inseguro na DOM (`javascript:`), criação pesquisável de propriedade `phone` na UI (`pt`), e undo/redo via `DataApi` (`patchPilotDataCell` / `pilotDataHistoryChange`) para ordem de `multiSelect`.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **62 arquivos de teste passados (62)**, **471 testes passados (471)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4624` módulos transformados no renderer; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,979.82 kB` | gzip `545.31 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de UI e persistência foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura do aplicativo desktop nem de cofres reais do usuário.
2. **Toolchain Rust (`cargo` / `rustc`):** não instalada neste ambiente (`Get-Command cargo, rustc` indisponível); a alteração pontual em `src-tauri/src/lib.rs` (extensão de `is_web_url` para `tel:` com `+` opcional e dígitos ASCII) não foi compilada/testada via `cargo`.
3. **Texto multilinha na origem `TableView`:** respeitando a trava explícita de regressão `#370` (`linkedViewFrozenAndRowHeight.e003.test.ts`), células `text` não-wrapped e não expandidas mantêm `<input class="prop-input">` em `Shift+Enter` para preservar foco/rascunho; a edição multilinha via `<textarea>` na origem ocorre em colunas com `wrap: true` ou linhas expandidas, enquanto `PolarisDadosView` usa `<textarea>` diretamente em todas as células `text`.
