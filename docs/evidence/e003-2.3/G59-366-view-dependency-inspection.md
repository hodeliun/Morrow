# E003-G59 (#366) — Inspeção de Dependências, Troca Segura de Fonte e Remoção Exclusiva de Embed

**Ticket:** `#366` — E003 · Inspecionar dependências de uma view antes de excluir ou mudar a fonte  
**Grupo:** `E003-G59` (P1 · 2 pontos · Família `#199` · Especificação `#354` · Contrato `PAR-004`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#365` (`c70257f`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Módulo Puro de Inspeção de Dependências (`src/core/databaseDependencies.ts`)
- `inspectDatabaseDependencies(state, databaseId)`: mapeia para um banco de origem todas as instâncias de views vinculadas (`polarisDadosView`) em todas as páginas vivas do cofre (com página hospedeira, `viewId`, título local, layout, `columnOrder` e `filterPropertyId`), embeds oficiais por nome (`![[Banco]]` / `![[Banco#View]]`), relações recebidas/enviadas (`incomingRelations` / `outgoingRelations`) e fórmulas dependentes (`prop(...)` locais e `rollup(...)` entre bancos).
- `inspectLinkedViewDependencies(state, pageId, viewId)`: inspeciona uma instância vinculada específica, listando instâncias irmãs, embeds oficiais, propriedades referenciadas e fórmulas impactadas.
- `inspectSourceChangeCompatibility(...)`: valida pré-condições de troca de fonte (existência, não estar na lixeira, `kind === 'database'`, ausência de proteção `#357` na origem/destino/linhas ou na nota hospedeira, e compatibilidade de `columnOrder` + `filter` com o esquema do novo banco).
- `inspectPropertyDeletionImpact(state, databaseId, propertyId)`: mapeia views vinculadas, views da origem e fórmulas que referenciam uma propriedade antes de excluir.

### 1.2 Troca Segura de Fonte e Remoção Exclusiva de Embed (`src/app/dados/linkedViewHost.ts`, `PolarisDadosView.ts`, `builtinDados.ts`, `mount.ts`)
- `changeLinkedViewSource`: executa validação completa pré-escrita (`inspectSourceChangeCompatibility`, `session.protectedReasons`, `session.unreadable`, modo leitura) e recusa sem alterar estado nem bytes em disco quando o destino não existe, não é banco, está protegido (`#357`) ou possui esquema incompatível. Quando compatível, atualiza apenas o `sourceDatabaseId` da instância selecionada e sincroniza com o editor.
- `removeLinkedViewEmbed` + ponte de editor em `src/app/editor/PolarisDadosView.ts`: recusa remoção quando a nota hospedeira está protegida/somente leitura (`#357`), e quando editável remove exclusivamente o nó `polarisDadosView` da nota hospedeira via transação ProseMirror (preservando `undo`/`redo` nativo no editor, persistência após salvar/reabrir, todas as linhas/esquema/fórmulas do banco de origem, embeds vinculados irmãos e embeds oficiais `![[Banco#View]]`). Também disponibiliza remoção segura em fallback quando a fonte está ausente/protegida e a nota hospedeira é editável.
- Menu **Opções** da view vinculada (`src/app/dados/mount.ts`): adiciona seção **Dependências** (`view-dependencies-toggle`), **Mudar fonte** (`view-change-source-toggle` com seletor de destino, prévia de instâncias preservadas e bloqueio/alerta de incompatibilidade antes de confirmar) e **Remover esta visualização** (`view-remove-toggle` com prévia de impacto e confirmação).

### 1.3 Inspeção e Proteção na Origem (`DatabaseView.tsx`, `PropertySettings.tsx`, `operations.ts`)
- `src/app/components/database/DatabaseView.tsx`: adiciona **Dependências** no menu **Opções** da origem (`db-dependencies`) abrindo `DatabaseDependenciesPanel` com resumo de impacto, views vinculadas, embeds oficiais, relações e fórmulas dependentes (com navegação para as notas hospedeiras).
- `src/app/components/database/PropertySettings.tsx`: exibe alerta de impacto (`data-property-dependencies="true"`) e exige confirmação com resumo dos itens afetados antes de excluir uma propriedade referenciada por views vinculadas, views da origem ou fórmulas.
- `src/app/operations.ts`: `trashPage` e `deleteForever` consultam `inspectDatabaseDependencies` e apresentam confirmação listando dependências ativas antes de mover um banco referenciado para a lixeira ou excluí-lo permanentemente.
- `src/app/dados/locale.ts`, `src/app/i18n/locales/{en,pt,es}.ts` e `src/app/styles/features.css`: traduções completas em `pt`/`en`/`es` e estilos do painel de dependências.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/databaseDependencies.test.ts` (**4 testes**):
  1. Extração segura de `prop(...)` e `rollup(...)` em fórmulas válidas e malformadas.
  2. Mapa de dependências identificando múltiplos embeds vinculados (`lv-1`, `lv-2`), embeds oficiais por nome (`![[Projects]]`, `![[Projects#Table]]`), relações recebidas e fórmulas locais/cross-database (`Weighted`, `Clients.Average Score`), ignorando notas na lixeira.
  3. Recusa de troca de fonte incompatível (destino não-banco, inexistente, protegido `#357` e esquema incompatível com `columnOrder`/`filter`) e permissão para banco compatível.
  4. Impacto de exclusão de propriedade em views vinculadas, views da origem e fórmulas.
- `src/app/dados/linkedViewDependencies.e003.test.ts` (**4 testes**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Exibição do mapa completo de dependências em **Opções → Dependências** da view vinculada e da origem (`DatabaseView`), prévia antes de remover, alerta em `PropertySettings` para coluna `Score` e confirmação de `trashPage` preservando o banco intacto.
  2. Recusa programática e de UI para troca de fonte incompatível (`People`, `Readme`, inexistente e banco protegido `#357`) com 0 alterações de bytes/estado, seguida de troca compatível para `Archive` com persistência após reabrir e preservação de `lv-2`.
  3. Recusa de remoção em nota hospedeira protegida (`#357`) e em modo somente leitura, e remoção exclusiva de `lv-1` em nota editável com suporte a `undo`/`redo` no editor e persistência após salvar e reabrir mantendo linhas, esquema, fórmula `Weighted`, `lv-2` e `![[Projects#Table]]` intactos.
  4. Traduções `pt`/`es`/`en` no menu Opções da view vinculada.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **53 arquivos de teste passados (53)**, **428 testes passados (428)**, 0 falhos, 0 pulados (`+8` novos testes: `4` em `src/core/databaseDependencies.test.ts` e `4` em `src/app/dados/linkedViewDependencies.e003.test.ts`).
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4619` módulos transformados no renderer, `dist/index.html` `2.26 kB` | gzip `0.75 kB`; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,967.15 kB` | gzip `542.74 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** `rustc` e `cargo` não estão disponíveis nesta máquina Windows; esta entrega não modifica código Rust em `src-tauri/`.
2. **Ambiente sintético sem janela desktop real:** toda validação de UI, TipTap, `DatabaseView`, `PropertySettings`, `PageEditor` e persistência foi executada via Vitest (`happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`), sem abrir o app pessoal nem cofres reais.

---

## 5. Adendo — Rodada de Correção A (`#366` após `#367`)

- **Bug 2 (validação de tipo/operador em `filterGroups`):** `src/core/polarisDadosView.ts` exporta `polarisDadosFilterOperatorsForType` (reutilizada por `src/app/dados/linkedViewFilters.ts` e `src/core/databaseDependencies.ts`). `inspectSourceChangeCompatibility` valida cada regra de `filterGroups` (incluindo `row-title` vs propriedades de destino), reportando `filterIssue.kind` como `'missing-property'`, `'not-numeric'` ou `'incompatible-operator'` e bloqueando com `blocker: 'incompatible-schema'`.
- **Bug 3 (metadados de coluna sem `columnOrder`):** `collectReferencedColumnIds` em `src/core/databaseDependencies.ts` inclui IDs de `hiddenColumns`, `columnWidths`, `columnAlign` e `columnWrap` (exceto `row-title`) tanto no mapa de dependências (`toLinkedViewInstance`) quanto na checagem de compatibilidade de troca de fonte. `changeLinkedViewSource` (`src/app/dados/linkedViewHost.ts`) também filtra esses campos contra o esquema de destino ao gravar `nextData` para impedir metadados órfãos.
- **Bug 4 (remoção imediata via fallback):** `src/app/editor/PolarisDadosView.ts` chama `commitPageEditorDraft(context.session, context.pageId)` sincronamente após `removeViewNodeFromEditor()` antes de `context.session.flush()`, eliminando dependência do debounce de 250ms.
- **Revalidação (`npm run check` completo após todas as correções):** `typecheck` PASS, `lint` PASS, `vitest run` **55 arquivos passados (55)** / **440 testes passados (440)** (`6` em `src/core/databaseDependencies.test.ts`, `6` em `src/app/dados/linkedViewDependencies.e003.test.ts`), `build:web` (`4620` módulos, `dist/index.html` `2.26 kB` | gzip `0.75 kB`) e `build:mcp` (`466` módulos, `dist-mcp/index.js` `1,972.82 kB` | gzip `543.78 kB`) — exit `0`.
