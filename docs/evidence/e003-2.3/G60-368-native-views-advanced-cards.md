# E003-G60 (#368) — Cartões Avançados nas Views Nativas com Timeline e Form em Paralelo

**Ticket:** `#368` — E003 · Preservar cartões avançados nas views nativas  
**Grupo:** `E003-G60` (P1 · 3 pontos · Família `#199` · Especificação `#354` · Contratos `PAR-001`, `PAR-105`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#370` (`92887ac`)

---

## 1. Resumo Técnico das Mudanças

- **`src/app/components/database/DatabaseView.tsx`:**
  - **`Card` (`BoardView` e `GalleryView`):** passa a suportar `page.cover` (`gradient-1`..`gradient-12` via classes `.db-cover.cover-gradient-*` e caminhos/IDs de imagem do cofre resolvidos via `fileUrl`) com fallback recursivo para a primeira imagem no corpo do documento (`firstDocImage`), além de corrigir o estado assíncrono da imagem ao alternar/limpar capas.
  - **`BoardView`:** passa a exibir capa/imagem nos cartões que possuem `page.cover` ou imagem no corpo do documento, preservando a altura compacta nos cartões sem mídia; mantém agrupamento (`groupBy`, `groupOrder`, `hiddenGroups`, `hideEmptyGroups`), propriedades visíveis (`hidden` / `columns` excluindo o campo de agrupamento), barra de progresso de checklists e todos os tipos de propriedade (`select`, `multiSelect`, `checkbox`, `number` com `display: 'bar'`, `date`, `formula`, `relation`, `text`, `url`).
  - **`CalendarView` & `src/app/styles/features.css`:** recebe `props={visible}` da view de calendário e renderiza o ícone da linha (`row.icon`) e as propriedades configuradas como visíveis (excluindo o próprio `dateProp`) em `.db-event-title` e `.db-event-props`, aceitando também valores `YYYY-MM-DD...` normalizados para os 10 primeiros caracteres.
  - **`withViewType`:** extrai helper compartilhado entre `Toolbar` e `ViewSettings` preservando `groupBy`, `dateProp` e `endProp` ao alternar/converter o tipo de uma view para `timeline`.
- **`src/app/components/database/FormView.tsx`:**
  - Adiciona `aria-label={prop.name}` no `<input>` padrão de `FormInput` para acessibilidade dos campos `text`, `number`, `url` e `relation` no formulário.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- `src/app/components/database/nativeViewsAdvancedCards.e003.test.ts` (**3 testes**, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):
  1. **Schema único com todas as 7 views (`table`, `board`, `calendar`, `list`, `gallery`, `timeline`, `form`) + view vinculada (`PolarisDadosView` em `Overview.md`):**
     - Verifica `table` (`frozen = 2`, `rowHeight = 'tall'`, fórmulas, barra de progresso, checkbox, select);
     - Verifica `board` agrupado por `Stage`, cartões com `page.cover` de imagem do cofre (`Roadmap/attachments/alpha-hero.png`), gradiente (`gradient-3`) e imagem inline no corpo (`Roadmap/attachments/gamma-diagram.png`), progresso de checklist (`1/2`) e propriedades visíveis isoladas por view;
     - Verifica `calendar` posicionado por `Start` exibindo propriedades visíveis configuradas na view de calendário;
     - Verifica `list` e `gallery` agrupados com campos visíveis independentes e capas;
     - Verifica `timeline` com barras proporcionais a `dateProp` (`start`) e `endProp` (`end`) e alças de redimensionamento;
     - Verifica `form` ocultando fórmulas e campos marcados em `hidden`, submetendo nova linha (`Delta`) com propagação imediata para `board`, `calendar`, `gallery`, `timeline`, `table` e para o `PolarisDadosView` em `Overview.md`;
     - Altera opções locais da `board` (visibilidade de propriedade e grupo oculto), verifica as guardas `#357` (`findUnrepresentablePageContent` retorna `null`), salva (`flush`), fecha e reabre o cofre comprovando persistência integral das 7 views e preservação de YAML desconhecido (`vaultSection`, `externalCatalog`, `legacyOrigin`, `customMetric`).
  2. **Isolamento independente de `groupBy` entre `gallery`/`list` e `board`:**
     - Altera `groupBy` da `gallery` para propriedade `checkbox` (`done`), mantendo `board` agrupado por `stage`, com persistência confirmada após salvar e reabrir.
  3. **Atualização dinâmica de capa e configurações independentes de `calendar` e `timeline`:**
     - Atualiza `page.cover` (`gradient-3` → `gradient-9`) refletindo imediatamente em `board` e `gallery`; limpa `endProp` da `timeline` (spans de 1 dia sem alça `is-end`) e altera visibilidade de campos no `calendar` mantendo isolamento frente à `gallery` após salvar e reabrir.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **57 arquivos de teste passados (57)**, **448 testes passados (448)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4620` módulos transformados no renderer; `466` módulos transformados no MCP, `dist-mcp/index.js` `1,974.00 kB` | gzip `544.05 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de UI, cartões, capas (`memory://` e CSS gradientes), `TimelineView`, `FormView` e `PolarisDadosView` foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura de janela desktop Electron/Tauri real nem medição visual em Chromium/WebView2.
2. **Toolchain Rust (`rustc` / `cargo`):** não utilizada nesta entrega (sem alterações em `src-tauri/`).
