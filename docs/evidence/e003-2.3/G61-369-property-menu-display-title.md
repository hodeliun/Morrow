# E003-G61 (#369) — Menu de Propriedades na Origem, Rótulo de Título e Propriedade de Exibição

**Ticket:** `#369` — E003 · Editar propriedades no menu e configurar o título de exibição  
**Grupo:** `E003-G61` (P1 · 2 pontos · Família `#197` · Especificação `#354` · Contratos `PAR-009`, `PAR-010`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#370` (`e86997e`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Esquema `titleLabel` e `displayPropertyId` Retrocompatível (`PAR-010`)
- **`src/core/model.ts`, `src/core/migrations.ts`, `src/core/vault/pageFile.ts`, `src/core/vault/compatibility.ts`:**
  - Adiciona `titleLabel?: string` e `displayPropertyId?: string | null` a `DatabaseDef`.
  - `normalizeDatabase` e `databaseToYaml` normalizam espaços/limites (`200` chars) e omitem defaults (`titleLabel` vazio, `displayPropertyId` nulo ou ausente em `properties`), preservando integralmente o formato YAML de cofres Morrow 2.3.0.
  - `compatibility.ts` passa a aceitar `titleLabel` e `displayPropertyId` válidos em `DATABASE_KEYS` e continua recusando com segurança campos inválidos/dangling, `titleAlias` (fork Electron schema-13), `fillMode` e demais metadados não suportados (`#357`).
- **`src/core/database.ts`:**
  - Adiciona `titleColumnLabel`, `titleLabelMatchesProperty` e `databaseRowLabel` (resolvendo o rótulo de exibição formatado pela propriedade configurada com fallback automático para `displayTitle(row)` quando vazio, sem alterar `page.title` nem `page.id`).
- **Propagação na Origem, Referências, Chips, Cartões e Views Vinculadas (`PAR-010`):**
  - `src/app/components/database/DatabaseView.tsx` (`TableView`, `TitleColumnSettings`, `Toolbar`, `RowTitle`, `Card`, `ListView`, `CalendarView`), `TimelineView.tsx`, `FormView.tsx`, `PropertyValue.tsx` (`RelationChips`, `RelationPicker`, `NewProperty`) e `src/app/editor/PageEditor.tsx` (`titleOf` para chips `[[Página]]`).
  - `src/app/dados/mount.ts`: reflete `titleLabel` na coluna `row-title` e no construtor de filtros sem corromper `columnOrder`/`filterGroups`, marca a coluna ativa de exibição (`data-display-property="true"` + `.db-display-indicator`) na grade vinculada e exibe `displayPropertyId` nos títulos de cartões/itens em `gallery` e `list` (com fallback para `row.title`).

### 1.2 Menu Completo de Cabeçalho de Propriedade na Origem (`PAR-009`)
- **`src/core/database.ts`, `src/app/components/database/data.ts`:**
  - Adiciona `insertPropertyInDatabase` / `insertPropertyAt` (inserção à esquerda/direita relativa à coluna título ou qualquer propriedade, atualizando `database.properties` e `view.columns` quando definido).
  - Adiciona `planDuplicateProperty` / `duplicateProperty` para duplicação **com valores** (lote único de sessão/revisão via `runAll`, preservando `row.extra` e recusando antes de qualquer escrita quando o banco ou alguma linha viva está protegida `#357`) e **sem valores** (somente estrutura).
- **`src/app/components/database/PropertySettings.tsx`, `src/app/components/database/DatabaseView.tsx`:**
  - Cabeçalho da coluna título (`button.db-title-header`) abre `TitleColumnSettings` para renomear `titleLabel` (com validação de colisão contra propriedades existentes), restaurar rótulo padrão, restaurar `displayPropertyId` para a coluna título padrão, ordenar (`asc`/`desc`), filtrar diretamente e inserir coluna à esquerda/direita.
  - Menu de propriedade (`PropertySettings`) passa a oferecer: definir/restaurar `displayPropertyId`, ordenar (`asc`/`desc`), filtro inline direto na coluna (`ColumnFilterControl`), inserir coluna à esquerda/direita (`InsertColumnPopover`), duplicar com valores e duplicar sem valores, além de limpar `displayPropertyId` e preservar `automations`/`titleLabel` ao excluir uma propriedade.
  - Traduções completas em `pt`, `en` e `es` (`src/app/i18n/locales/{pt,en,es}.ts` e `src/app/dados/locale.ts`) e estilos em `src/app/styles/features.css`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/propertyMenuAndDisplay.e003.test.ts` (**3 testes**, `+3` novos):
  - Resolução de `titleLabel` e `displayPropertyId` com fallback para `displayTitle(row)`, preservação de `row.title` e `row.id` e restauração para defaults.
  - Omissão de defaults no codec YAML (`pageFile.ts`), normalização em `migrations.ts` e validação em `compatibility.ts`.
  - Inserção de colunas em posição específica (esquerda/direita de coluna e à esquerda da coluna título) e duplicação em lote com valores e sem valores preservando `row.extra`.
- `src/app/dados/propertyMenuAndDisplay.e003.test.ts` (**3 testes**, `+3` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Renomeação e restauração de `titleLabel` (com bloqueio de colisão), configuração e restauração de `displayPropertyId` com propagação simultânea para origem (`TableView`, `ListView`, `FormView`), `RelationChips`, chips `[[Alpha]]` no `PageEditor` e `PolarisDadosView` (`table` + `gallery`), preservando `page.title`, `page.id`, comentários/chaves YAML desconhecidas e `columnOrder`/`filterGroups` após salvar, fechar e reabrir.
  2. Inserção à esquerda e à direita pelo menu da coluna na origem, duplicação **com valores** e **sem valores**, ordenação (`desc`) e filtro inline direto pelo menu da coluna, confirmando consistência em `PolarisDadosView` e preservação de âncoras/comentários YAML nas linhas.
  3. Recusa segura `#357` em bancos protegidos (`E003_PILOT_22_DATABASE`, `E003_FORMAT13_DATABASE`) e em banco com linha protegida (`ProtectedRow.md`) ao duplicar com valores sem mutar estado nem bytes em disco, bloqueio em modo `readonly`, e traduções `pt`/`en`/`es`.
- `src/core/vault/compatibility.test.ts` (**6 testes**, asserções atualizadas para `#369`) e `src/storage/compatibility.e003.test.ts` (**11 testes**, `+1` novo):
  - Aceita `titleLabel` e `displayPropertyId` válidos (incluindo `E003_FORMAT12_DATABASE` em edição e reabertura) e mantém recusa segura `#357` para `titleAlias` (`E003_FORMAT13_DATABASE`), `displayPropertyId` inexistente, `titleLabel` vazio, `fillMode` e demais formatos não suportados.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **59 arquivos de teste passados (59)**, **457 testes passados (457)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4620` módulos transformados no renderer; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,975.53 kB` | gzip `544.35 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de interface (`DatabaseView`, `PropertySettings`, `PageEditor`, `PolarisDadosView`, `RelationChips`) e persistência em disco simulado foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura do aplicativo desktop nem de cofres reais.
2. **Toolchain Rust (`rustc` / `cargo`):** não utilizada nesta entrega (sem alterações em `src-tauri/`).
3. **Referências em menus de busca/Quick Switcher fora de cartões/chips/views:** `displayPropertyId` foi aplicado nas views nativas (`TableView` indicador, `Card` em `BoardView`/`GalleryView`, `ListView`, `CalendarView`, `TimelineView`), chips de relação (`RelationChips`/`RelationPicker`), links `[[...]]` no `PageEditor` e views vinculadas (`PolarisDadosView`); a pesquisa global (`search.ts`) e a árvore lateral (`Sidebar`) continuam exibindo `page.title` para preservar localização canônica de arquivos/notas.

---

## 5. Adendo pós-Revisão (`#369` × `#372`/`#373`)

- **`src/core/database.ts` (`databaseRowLabel`):** sem alterar `formatValue`, passa a formatar números/fórmulas com formatação numérica configurada (`display`, `currency`, `precision`, `locale`, `negativeStyle`) via `formatPropNumber(raw, property, resolveDisplayLocale('en'))`, preservando fallback `.trim() || displayTitle(row)`.
- **`src/app/dados/mount.ts` (`linkedRowDisplayLabel`):** sem alterar `displayCell`, importa `contactDisplayText` de `../../core/contacts` e retorna `contactDisplayText(property.type, display.value).trim() || row.title` quando `isContactPropType(property.type) && display.kind === 'text'`.
- **Novos testes de regressão:** `src/core/propertyMenuAndDisplay.e003.test.ts` (**4 testes**) e `src/app/dados/propertyMenuAndDisplay.e003.test.ts` (**4 testes**) cobrem `displayPropertyId` com número formatado (`currency: 'USD', precision: 2`, `9.996` → `"$10.00"`) e contato com rótulo (`"[Suporte](suporte@example.org)"` → `"Suporte"`).
- **`npm run check` após a correção:** **PASS** (exit `0`) — `typecheck`, `lint`, `vitest run` (**63 arquivos**, **477 testes passados**, 0 falhos, 0 pulados), `build:web` (`4625` módulos no renderer) e `build:mcp` (`467` módulos, `dist-mcp/index.js` `1,986.15 kB` | gzip `546.67 kB`).
