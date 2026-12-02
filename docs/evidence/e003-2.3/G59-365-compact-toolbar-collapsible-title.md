# E003-G59 (#365) — Barra Compacta e Título Recolhível em Views Vinculadas e Origem

**Ticket:** `#365` — E003 · Usar barra compacta e título recolhível em uma view vinculada  
**Grupo:** `E003-G59` (P1 · 2 pontos · Família `#199` · Especificação `#354` · Contratos `PAR-003`, `PAR-005`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#361` (`46c5f5b`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Codec Canônico Backward-Compatible (`v1`) e Privacidade da Origem (`PAR-003`)
- `src/core/polarisDadosView.ts`: estende `PolarisDadosViewData` com campos opcionais `hideTitle?: boolean`, `collapsed?: boolean`, `layout?: 'table' | 'list' | 'gallery'` e `search?: string` (`<= 500` caracteres). Valores padrão (`false`, `'table'`, `''`) continuam omitidos na serialização canônica para manter compatibilidade byte-a-byte com marcadores `v1` existentes, preservando rejeição estrita de chaves desconhecidas e payloads não-canônicos.
- `src/core/doc.ts`, `src/core/site.ts`, `src/app/editor/PolarisDadosView.ts`: declaram os novos atributos opcionais no nó TipTap `polarisDadosView` e impedem a exposição do título local ou do identificador/nome do banco de origem em texto plano, HTML estático e fallback quando `hideTitle === true`.
- `src/app/plugins/linkedViewApi.ts` e `src/storage/pilotLinkedViews.ts`: propagam `hideTitle`, `collapsed`, `layout` e `search` em `LinkedViewConfig`, `patchConfig`, `history` (undo/redo) e round-trip `page.setDoc`.

### 1.2 Título Independente, Ocultação, Recolhimento, Abrir Origem e Barra Compacta (`PAR-003`, `PAR-005`)
- `src/app/dados/linkedView.ts` e `src/app/dados/mount.ts`:
  - Barra compacta da view vinculada (`.polaris-dados-view-toolbar`) com botão **Recolher/Expandir** (`view-collapse-toggle`), campo inline editável para **renomear** o título local (`view-inline-title`) sem afetar a origem nem outros embeds, seletor de **layout** (`table` / `list` / `gallery`), campo de **busca rápida** (`view-quick-search`) em tempo real com persistência no `Enter`/`blur`, indicador com **Limpar filtros** (`view-clear-filters`) quando há filtro ou busca ativa, e botão **Opções** (`view-settings-toggle`).
  - Menu **Opções** unificado na view vinculada oferecendo ação explícita **Abrir origem** (`view-open-source`, sem vazar o nome da origem no rótulo ou quando oculto), toggles **Ocultar título** (`view-hide-title`) e **Recolher visualização** (`view-collapse-option`), seletor **Layout**, **Limpar filtros**, e o formulário de configuração (`#361`) de título, prioridade de colunas, filtro numérico e histórico (`undo`/`redo`).
  - Modo somente leitura continua permitindo busca rápida e recolhimento/expansão locais sem mutar o cofre.
- `src/core/model.ts`, `src/core/database.ts`, `src/core/migrations.ts`, `src/core/vault/compatibility.ts`, `src/core/vault/pageFile.ts`, `src/app/components/database/DatabaseView.tsx`:
  - Adicionam suporte a `ViewDef.search` (`matchesSearch` / `visibleRows`) e atualizam `DatabaseView` (usado na origem e em `EmbeddedDatabase` `![[Banco#View]]`) para barra compacta equivalente com seletor de **layout** (`.db-layout-select`), **busca rápida** (`.db-search`), **Limpar filtros** (`.db-filter-state`), menu **Opções** (`.db-options-button` / `.db-options-menu` reunindo Filtrar, Ordenar, Layout, Propriedades, Automações e Limpar filtros) e `useTranslation()` para reatividade imediata ao idioma.
- `src/app/i18n/locales/{en,pt,es}.ts`, `src/app/dados/locale.ts`: traduções completas em `en`, `pt` e `es`.
- `src/app/styles/features.css`: estilos da barra compacta, menu Opções, layouts `table` (`.polaris-dados-grid-wrap` com `overflow-x: auto`), `list` e `gallery`, e regras responsivas (`flex-wrap: wrap`, `min-width: 0`, `@media (max-width: 900px)`) para uso sem overflow bloqueante em layout estreito e zoom 125%.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/core/polarisDadosView.test.ts` (**3 testes**, `+1` novo):
  - Compatibilidade retroativa de marcadores `v1` legados sem campos opcionais, round-trip completo com `hideTitle`, `collapsed`, `layout` e `search`, rejeição de tipos inválidos/não-canônicos, e supressão de título/origem em `docToPlainText` e `docToHtml` quando `hideTitle: true`.
- `src/app/dados/linkedViewCompactToolbar.e003.test.ts` (**3 testes novos**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. Renomear título local sem contaminar origem ou outro embed, **Abrir origem** (`openPage` → `#/page/db-secret-projects`), **Ocultar título** sem expor nome/ID da origem no DOM, **Recolher/Expandir**, salvar/fechar/reabrir cofre e restaurar título.
  2. Equivalência de barra compacta (**busca rápida**, **Limpar filtros**, **seletor de layout** e **menu Opções**) na origem (`DatabaseView`), no embed nomeado oficial (`![[Secret Projects#Table]]`) e na view vinculada (`table` / `list` / `gallery`), com persistência após reabrir.
  3. Traduções `pt`/`es`/`en`, operação local em modo `readonly` (0 bytes alterados no cofre) e verificação de regras responsivas / viewport estreito equivalente a zoom 125%.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **51 arquivos de teste passados (51)**, **420 testes passados (420)**, 0 falhos, 0 pulados (`+4` novos testes: `1` em `src/core/polarisDadosView.test.ts` e `3` em `src/app/dados/linkedViewCompactToolbar.e003.test.ts`).
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `dist/index.html` `2.26 kB` | gzip `0.75 kB`; `dist-mcp/index.js` `1,967.15 kB` | gzip `542.74 kB`, `466` módulos transformados).

---

## 4. Limitações e Lacunas Honestas

1. **Ausência local de toolchain Rust (`rustc` / `cargo`):** `rustc` e `cargo` não estão instalados nesta máquina Windows; esta entrega não altera código Rust em `src-tauri/`, permanecendo `cargo fmt --check`, `cargo clippy`, `cargo test` e `tauri build` dependentes de ambiente com Rust.
2. **Ambiente sintético sem WebView2/janela desktop real:** toda validação de DOM, TipTap, `DatabaseView`, `EmbeddedDatabase`, `PolarisDadosView` e layout estreito equivalente a zoom 125% foi executada via Vitest (`happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`) e inspeção das regras CSS em `src/app/styles/features.css`, sem abrir o app pessoal nem cofres reais.
