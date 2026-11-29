# E003-G57 (#355) — Baseline Executável Oficial Morrow 2.3.0

**Ticket:** `#355` — E003 · Fixar referência executável oficial 2.3.0  
**Grupo:** `E003-G57` (P0 · 2 pontos · Família `#195` · Especificação `#354` · Contratos `PAR-103` a `PAR-114`)  
**Data da verificação:** 2026-11-29  

---

## 1. Identidade Git e Toolchain Local

| Item | Valor observado |
| --- | --- |
| Worktree | `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3` |
| Branch | `e003/integrated-2.3` |
| Commit base oficial (Morrow v2.3.0) | `3a90fd2a914fb685018349bc20dd773a38a57674` (`Changed the version to 2.3.0.`) |
| Tree SHA (`3a90fd2a914fb685018349bc20dd773a38a57674^{tree}`) | `ce4bbe741131311dce73a469447e3133b55ff558` |
| SO / Host / Shell | `Microsoft Windows NT 10.0.26200.0` / `CARLOS_PC` / PowerShell `5.1.26100.9818` |
| Git | `git version 2.55.0.windows.5` |
| Node.js | `v24.15.0` (`package.json` `engines.node`: `>=20.19`) |
| npm | `11.12.1` |
| Tauri CLI (npm local via `npx tauri --version`) | `tauri-cli 2.12.4` (`@tauri-apps/cli@^2.12.4`) |
| `rustc` | **Ausente** (não encontrado no `PATH`; `%USERPROFILE%\.cargo\bin` inexistente) |
| `cargo` | **Ausente** (não encontrado no `PATH`; `%USERPROFILE%\.cargo\bin` inexistente) |
| `cargo-tauri` | **Ausente** (não encontrado no `PATH`; `%USERPROFILE%\.cargo\bin` inexistente) |

Instalação de dependências no worktree:
- `npm ci` executado sobre `package-lock.json`: `added 480 packages, and audited 481 packages in 1m` (exit code `0`).

---

## 2. Scripts e Checks (`package.json`)

Todos os 14 scripts declarados em `package.json` (`morrow@2.3.0`):

| Script | Comando em `package.json` | Status nesta máquina | Resultado / Motivo objetivo |
| --- | --- | --- | --- |
| `typecheck` | `tsc -p tsconfig.json` | **Executado (PASS)** | Exit code `0`, sem erros de tipo. |
| `lint` | `eslint .` | **Executado (PASS)** | Exit code `0`, sem erros/warnings bloqueantes. |
| `test` | `vitest run` | **Executado (PASS)** | Exit code `0`: **39 arquivos de teste passados (39)**, **327 testes passados (327)**, 0 falhos, 0 pulados (`vitest v5.0.4`). |
| `build:mcp` | `vite build --config vite.config.mcp.ts` | **Executado (PASS)** | Exit code `0` (via `build:web`): `463` módulos transformados; gera `dist-mcp/index.js` (`1,900.30 kB` \| gzip `526.76 kB`). |
| `build:web` | `tsc -p tsconfig.json && vite build && npm run build:mcp` | **Executado (PASS)** | Exit code `0`: `vite v8.3.4` transformou `4594` módulos; gera `dist/index.html` (`2261` bytes), assets em `dist/assets/` e bundle MCP em `dist-mcp/index.js`. |
| `check` | `npm run typecheck && npm run lint && npm test && npm run build:web` | **Executado (PASS)** | Exit code `0`: pipeline web completo (`typecheck`, `lint`, `39 files / 327 tests`, `vite build` + `build:mcp`) verde em execução única. |
| `dev:web` | `vite` | **Disponível (não iniciado)** | Servidor interativo de desenvolvimento; não mantido em execução por se tratar de baseline headless/batch. |
| `format` | `prettier --write .` | **Disponível (não executado)** | Escreve alterações nos arquivos-fonte; omitido para preservar o código 2.3.0 intacto. |
| `tauri` | `tauri` | **Parcial (`npx tauri --version` PASS)** | CLI `@tauri-apps/cli` (`tauri-cli 2.12.4`) responde, porém subcomandos de build/dev nativo dependem de `cargo`/`rustc`. |
| `dev` | `tauri dev` | **Indisponível localmente** | Requer toolchain Rust (`rustc` / `cargo`) e compilação nativa em `src-tauri/` (`rust-version = "1.82"`). |
| `build` | `tauri build` | **Indisponível localmente** | Requer toolchain Rust (`rustc` / `cargo`) e compilação nativa Tauri/WebView2 (`src-tauri/Cargo.toml`). |
| `android:init` | `tauri android init` | **Indisponível localmente** | Requer Rust/Cargo + Android SDK/NDK (fora do ambiente Windows local). |
| `android:dev` | `tauri android dev` | **Indisponível localmente** | Requer Rust/Cargo + Android SDK/NDK. |
| `android:build` | `tauri android build` | **Indisponível localmente** | Requer Rust/Cargo + Android SDK/NDK. |

Checks nativos definidos em `.github/workflows/ci.yml` (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` em `src-tauri/`):
- **Indisponíveis nesta máquina** pela ausência de `rustc` e `cargo`.

---

## 3. Baseline das Capacidades 2.3.0 (Referência `PAR-103` a `PAR-114`)

### 3.1 Timeline

- **Arquivos-fonte principais:**
  - `src/core/model.ts`: inclui `'timeline'` em `ViewType` / `VIEW_TYPES` e `endProp?: string | null` em `ViewDef`.
  - `src/core/database.ts`: `VIEW_LABELS.timeline = 'Timeline'`; `newView('timeline', ...)` preenche `dateProp` com a primeira propriedade `date` e `endProp` com a segunda propriedade `date` (ou `null`).
  - `src/core/vault/pageFile.ts`: `databaseToYaml` persiste `view.endProp` no frontmatter da página de banco de dados.
  - `src/app/components/database/TimelineView.tsx`: exporta `TimelineScale` (`'week' | 'month' | 'quarter'`), `rowSpan`, `shiftSpan` e `TimelineView` (zoom por escala com `DAY_WIDTH = { week: 44, month: 18, quarter: 6 }`, arraste para mover barra ou ajustar `start`/`end`, clique simples abre a página via `openPage`, linhas sem data listadas em `<details className="db-timeline-unplaced">` com ação de posicionar em hoje).
  - `src/app/components/database/DatabaseView.tsx`: renderiza `<TimelineView>` quando `view.type === 'timeline'` e configura `timelineStart` / `timelineEnd` no painel de layout.
  - `src/app/styles/features.css` (`.db-timeline*`) e `src/app/i18n/labels.ts` / `locales/*.ts` (`database.timeline*`).
- **Testes existentes e execução direcionada:**
  - `src/app/components/database/views.test.ts` (`describe('a timeline')`): **2 testes passados** (`rowSpan` com início/fim, fallback de 1 dia e `end < start`; `shiftSpan` para `'move'`, `'start'`, `'end'` sem cruzar limites).
  - Comando direcionado: `npx vitest run src/core/automations.test.ts src/app/components/database/views.test.ts` → `2 passed (2)`, `6 passed (6)`.

### 3.2 Form

- **Arquivos-fonte principais:**
  - `src/core/model.ts`: inclui `'form'` em `ViewType` / `VIEW_TYPES`.
  - `src/core/database.ts`: `VIEW_LABELS.form = 'Form'`.
  - `src/app/components/database/FormView.tsx`:
    - `formFields(database, hidden)`: filtra propriedades excluindo `prop.type === 'formula'` e IDs presentes em `hidden`.
    - `formValues(fields, answers)`: omite respostas vazias (`undefined`, `null`, `''`, `[]`), converte `number` com `Number.isFinite`, e converte `relation` em string separada por vírgulas para `string[]`.
    - `FormView`: exige título não vazio (`database.formNeedsName`), cria linha via `createRow(dbId, formValues(...), title.trim())`, limpa campos e exibe toast (`database.formSent`). Suporta `checkbox`, `date`, `select`, `multiSelect`, `number`, `url`, `text`, `relation`.
  - `src/app/components/database/DatabaseView.tsx`: renderiza `<FormView>` quando `view.type === 'form'` e oculta o botão inferior `.db-new-row`.
- **Testes existentes e execução direcionada:**
  - `src/app/components/database/views.test.ts` (`describe('a form')`): **1 teste passado** (valida `formFields` omitindo `formula` e `formValues` convertendo `number` e `relation` enquanto omite texto vazio).

### 3.3 Automations

- **Arquivos-fonte principais:**
  - `src/core/automations.ts`:
    - `TODAY = 'today'`, interface `Automation` (`{ id, when: { prop, value }, then: { prop, value } }`).
    - `automationValues(database, before, after, today)`: avalia borda de transição (só dispara quando `after[when.prop]` casa com `when.value` e `before[when.prop]` não casava), substitui `TODAY` pela string `today`, e ignora propriedades `then.prop` inexistentes no schema ou já iguais ao valor alvo.
    - `normalizeAutomations(raw)`: limita a `50` itens e descarta entradas malformadas.
  - `src/core/model.ts` (`DatabaseDef.automations?: Automation[]`), `src/core/migrations.ts` (carrega/normaliza `automations`), `src/core/vault/pageFile.ts` (serializa `automations` no YAML do banco).
  - `src/app/workspace.ts`: `runAutomations(prior, next, commands)` executado após comandos `page.setProperties`, `page.setFields` e `page.create` bem-sucedidos em `run()`, aplicando `page.setProperties` se `automationValues` retornar valores.
  - `src/app/components/database/AutomationsPanel.tsx` & `DatabaseView.tsx`: aba `automations` no toolbar do banco; permite observar propriedades `select | multiSelect | checkbox` e definir propriedades `select | multiSelect | checkbox | date ('today') | text | number`.
- **Testes existentes e execução direcionada:**
  - `src/core/automations.test.ts` (`describe('database automations')`): **3 testes passados** (disparo na transição de `select`/`checkbox` com `TODAY`, silêncio quando o valor observado já estava presente em edições subsequentes, e normalização descartando itens inválidos).

### 3.4 Plugins Oficiais

- **Documentação e contrato:**
  - `PLUGINS.md`: especifica plugins no cofre em `.morrow/plugins/<id>/` com `manifest.json` e `main.js` (export default de função `(morrow) => cleanup?`).
- **Arquivos-fonte principais:**
  - `src/app/plugins/index.ts`:
    - Constantes: `PLUGINS_FOLDER = '.morrow/plugins'`, `SETTINGS_FILE = '.morrow/plugins.json'`, validação de ID `/^[a-z0-9][\w-]{0,63}$/i`.
    - Gerenciamento: `listPlugins`, `startPlugins` (só carrega se `getPreferences().plugins` estiver ativo), `stopPlugins`, `setPluginEnabled`, `reloadPlugin`, `openPluginsFolder`.
    - Carregamento dinâmico: lê `main.js` do cofre, cria `Blob` + `URL.createObjectURL` e executa `import(/* @vite-ignore */ url)`.
    - API `pluginApi`: `version`, `plugin`, `commands.add`, `slash.add`, `pages.{list,get,read,current,open,create,write}`, `editor.{insert,selectedText}`, `onChange`, `notice`, `styles.add`, `storage.{get,set}` (`data.json`), `register`.
  - `src/app/plugins/registry.ts`: `pluginActions`, `pluginBlocks`, `addPluginAction`, `addPluginBlock`, `subscribePlugins`, `pluginsVersion`.
  - Pontos de integração: `src/main.tsx` (`void startPlugins()` no boot do workspace), `src/app/actions.ts` (`[...ACTIONS, ...pluginActions()]`), `src/app/editor/SlashCommand.ts` (`[...BLOCK_ITEMS.map(localized), ...pluginBlocks()]`), `src/app/components/PluginSettings.tsx` & `src/app/components/Settings.tsx` (`Settings → Plugins`).
- **Testes existentes:**
  - **Nenhum teste unitário ou de integração dedicado para `src/app/plugins/`** no Morrow 2.3.0 (busca por `*.test.*` encontra `plugin` apenas no contexto interno de `EditorView.state.plugins` do ProseMirror em `src/app/editor/editor.test.ts`).

---

## 4. Smoke Reproduzível em Cofre Sintético Descartável

- **Isolamento:** Executado integralmente em diretório temporário descartável (`$env:TEMP\morrow-e003-g57-smoke\vault`), sem abrir o aplicativo desktop instalado, sem ler/alterar perfis em `%APPDATA%` (override explícito via `MORROW_MCP_ENABLED=1`) e sem acessar cofres pessoais.
- **Conteúdo sintético criado:**
  - `Welcome.md` (frontmatter `tags: [smoke, baseline]` e wikilink `[[Projects/Roadmap]]`).
  - `Projects/Roadmap.md` (frontmatter `database` completo com propriedades `status`, `start`, `end`, `finished`, views `timeline` e `form`, e automação `status: done -> finished: today`).
  - `Projects/Roadmap/Task Alpha.md` (linha sintética com `status: todo`, `start: 2026-11-20`, `end: 2026-11-24`).
  - `.morrow/plugins/smoke-word-count/{manifest.json,main.js}` e `.morrow/plugins.json`.
- **Comandos executados:**
  1. `node dist-mcp/index.js --version`
  2. Cliente Node stdio JSON-RPC (`$env:TEMP\morrow-e003-g57-smoke\run-smoke.mjs`) iniciando `node dist-mcp/index.js --vault "$env:TEMP\morrow-e003-g57-smoke\vault"` com `MORROW_MCP_ENABLED=1`, seguido de limpeza completa (`Remove-Item -Recurse -Force`).
- **Resultados reais observados:**
  - `dist-mcp/index.js --version` → `v2.3.0`
  - `dist/index.html bytes: 2261`
  - `initialize` → `serverInfo: {"name":"morrow","version":"2.3.0"}`
  - `tools/call list_pages` (raiz do cofre) → `count: 2`, `titles: Projects, Welcome`
  - `tools/call read_page` (`page: "Roadmap"`) → leitura bem-sucedida do arquivo em subpasta (`Projects/Roadmap.md`)
  - `tools/call create_page` (`title: "Smoke Created Note"`, `tags: ["smoke-write"]`) → `ok: true`, ID gerado `74110791`, arquivo `Smoke Created Note.md` gravado e verificado em disco
  - `tools/call search_pages` (`query: "Smoke Created"`) → encontrou `Smoke Created Note`
  - `.morrow/workspace.json` persistido com `5` páginas no registro (`Welcome`, `Projects`, `Roadmap`, `Task Alpha`, `Smoke Created Note`)
  - Exit code do smoke: `0`; remoção do diretório temporário confirmada (`tempCleaned=True`).

---

## 5. Limitações e Lacunas Honestas

1. **Build nativo desktop (Tauri / WebView2 / Rust) e suíte Rust não executados localmente:** `rustc`, `cargo` e `cargo-tauri` estão ausentes nesta máquina Windows. Comandos `npm run build`, `npm run dev`, `android:*` e os checks de CI em `src-tauri/` (`cargo fmt --check`, `cargo clippy`, `cargo test`) permanecem dependentes de toolchain Rust local ou runner de CI.
2. **Sem execução interativa de janela WebView2:** Além da ausência de Rust/Cargo para compilar o binário local, não foi aberto nenhum app instalado ou janela desktop para manter isolamento estrito de perfil e cofres reais.
3. **Cobertura de testes na versão base 2.3.0:**
   - **Plugins oficiais:** sem cobertura automatizada em `src/app/plugins/` no código base 2.3.0.
   - **Timeline e Form:** `views.test.ts` testa funções puras (`rowSpan`, `shiftSpan`, `formFields`, `formValues`), sem testes de renderização/interação DOM para `TimelineView.tsx` e `FormView.tsx`.
   - **Automations:** `automations.test.ts` testa `automationValues` e `normalizeAutomations`, sem testes dedicados para `AutomationsPanel.tsx` ou disparo via `runAutomations` em `src/app/workspace.ts`.
4. **Warnings pré-existentes não bloqueantes na suíte Vitest 2.3.0:** Durante `npm test`, o Vitest registrou saída em `stderr` de ambiente JSDOM/Happy-DOM (`Warning: KaTeX doesn't work in quirks mode` em `editor.test.ts`/`find.test.ts`/`BulkEdit.test.ts`, um aviso `act(...)` em `BulkEdit.test.ts` e `TextSelection endpoint not pointing into a node with inline content` em `editor.test.ts`), com todas as 39 suítes e 327 asserções passando (`exit code 0`).
