# E003-G61 (#373) — Moeda, Percentual, Barra, Escala e Preservação do Número Bruto

**Ticket:** `#373` — E003 · Editar moeda, percentual e escala mantendo o número bruto  
**Grupo:** `E003-G61` (P1 · 3 pontos · Família `#197` · Especificação `#354` · Contratos `PAR-014`, `PAR-015`)  
**Branch / Base:** `e003/integrated-2.3` sobre `#372` (`6bb2d72`)

---

## 1. Resumo Técnico das Mudanças

### 1.1 Esquema, Persistência YAML, Conversão e Guardas `#357` (`PAR-014`, `PAR-015`)
- **`src/core/model.ts`:**
  - Expande `PropDef` com `display?: 'bar' | 'currency' | 'percent' | 'scale'`, `precision?: number`, `locale?: string`, `negativeStyle?: 'minus' | 'parentheses'`, `min?: number`, `max?: number`, `step?: number` e adiciona `isValidLocaleTag` (validação BCP 47 via `Intl.getCanonicalLocales` e `Intl.NumberFormat`).
- **`src/core/numberFormatting.ts` & `src/app/dados/numberFormatting.ts`:**
  - Centraliza a formatação e validação numérica compartilhada entre `DatabaseView`, `PolarisDadosView`, `commands.ts` e `session.ts`:
    - `formatPropNumber`: formata número padrão, moeda (`USD`/`BRL`/`EUR`/`JPY`, respeitando precisão ISO padrão quando `precision` é omitido e casas explícitas quando configurado), percentual (`0.25` → `25%`), localidade (`en-US`, `pt-BR`, `de-DE`, etc.) e estilo de negativo (`minus` vs `parentheses`).
    - `progressBarMetrics`: calcula proporção proporcional a `[min ?? 0, max ?? 100]` com clamp em `[0, 1]`.
    - `scaleMetrics`: calcula escala visual em estrelas (`1..5` / inteiros até 10 unidades) ou trilha contínua `[min, max]`.
    - `validateNumericConstraint`: valida `min`, `max` e `step` (ancorado em `min ?? 0` com tolerância `1e-8`) sobre o **valor bruto antes do arredondamento de exibição**.
- **`src/core/migrations.ts`, `src/core/vault/pageFile.ts`, `src/core/vault/compatibility.ts`, `src/core/propertyConversion.ts`:**
  - `normalizeProp` e `databaseToYaml` normalizam e persistem `display`, `currency`, `precision`, `locale`, `negativeStyle`, `min`, `max` e `step`, omitindo defaults (`negativeStyle: 'minus'`, `display` padrão, `max: 100` em `bar` sem `min`/`step`) para manter retrocompatibilidade 2.3.0.
  - `compatibility.ts` inclui os novos campos em `PROPERTY_KEYS` e valida rigorosamente tipos, faixas (`precision` inteiro `0..20`, `step > 0`, `min <= max`, tag BCP 47 válida e `negativeStyle` permitido), mantendo os guardas `#357`.
  - `propertyConversion.ts` preserva metadados numéricos e restrições nas conversões envolvendo `number` e `formula`.
- **`src/core/commands.ts`, `src/core/database.ts`, `src/storage/session.ts`:**
  - `commands.ts` (`page.setProperties` e `page.create`) e `WorkspaceSession.patchPilotDataCell` validam `validateNumericConstraint` contra o número bruto antes de mutar estado ou gravar no cofre, recusando valores fora de `min`/`max`/`step` sem corromper o valor anterior.
  - `database.ts` (`matchesSearch`) passa a buscar também pelo texto formatado de números/fórmulas além do valor bruto.

### 1.2 Origem (`DatabaseView` / `PropertySettings`) e View Vinculada (`PolarisDadosView`)
- **`src/app/components/database/formatCatalogs.ts` & `PropertySettings.tsx`:**
  - Adiciona catálogo pesquisável de localidades (`localeCatalog`), seletor segmentado de exibição (`Número`, `Moeda`, `Percentual`, `Barra de progresso`, `Escala`), código de moeda pesquisável, precisão (`Automática`, `0..10`), estilo de negativo (`minus` vs `parentheses`) e campos de `min`, `max` e `step` com validação.
- **`src/app/components/database/PropertyValue.tsx`, `BulkEdit.tsx`, `FormView.tsx`, `src/app/styles/features.css`:**
  - `PropertyDisplay`, `FormulaCell` e `NumberCell` renderizam formatação idêntica (`formatPropNumber`, `ProgressBar` com `min..max` e `ScaleDisplay`).
  - `NumberCell` exibe o valor formatado/arredondado quando inativo e abre `<input type="number" step="any">` com o **número bruto exato** ao editar; valida `min`/`max`/`step` antes do arredondamento e grava sempre o número bruto exato via `WorkspaceSession`, exibindo `role="alert"` + toast em caso de recusa.
  - `BulkEdit.tsx` e `FormView.tsx` validam as mesmas restrições antes de enviar mutações.
- **`src/app/dados/mount.ts`, `src/app/dados/locale.ts`, `src/app/i18n/locales/{en,pt,es}.ts`:**
  - `PolarisDadosView` reutiliza `formatPropNumber`, `progressBarMetrics`, `scaleMetrics`, `resolveDisplayLocale` e `validateNumericConstraint` para renderizar moeda, percentual, localidade, precisão, negativos, barra (`number` e `formula`) e escala de forma idêntica à origem, valida limites e passo antes de chamar `data.patchCell` e atualiza células imediatamente via `propFormatSignature`.
  - Traduções completas em `pt`, `en` e `es`.

---

## 2. Cobertura de Testes Automatizados (100% Sintéticos)

- **`src/app/dados/numberCurrencyPercentScale.e003.test.ts` (4 testes, `+4` novos, `happy-dom` + `MemoryVault` + `VaultRepository` + `WorkspaceSession`):**
  1. Renderização idêntica entre Origem (`DatabaseView`) e View Vinculada (`PolarisDadosView`) para moeda (`USD`/`BRL`/`EUR`/`JPY`), localidade (`en-US`, `pt-BR`, `de-DE`), precisão, negativos (`minus` vs `parentheses`), percentual (`0.25` → `25%`), barra com `min..max` (`10..50`, `30` → `50%`) e escala (`1..5` estrelas + `4 / 5`).
  2. Validação de `min`/`max`/`step` antes do arredondamento (`9.996` aceito em `max: 10`, exibido como `$10.00` enquanto grava `9.996` no YAML e alimenta `prop("Price") * 1000` = `9,996`; `10.004` e `0.27` em `step: 0.05` recusados sem corromper valores anteriores; `0.75` editado na view vinculada refletindo `75%` na origem e sobrevivendo `flush` + `close` + reabertura preservando comentários, âncoras e chaves YAML desconhecidas).
  3. Configuração completa via `PropertySettings.tsx` (`pt`), omissão de defaults no YAML (`display: bar` sem `max: 100`, sem `precision`/`locale`/`negativeStyle` padrão) e guardas `#357` (`findUnrepresentablePageContent`).
  4. Recusa direta em `session.patchPilotDataCell` para valores abaixo de `min` e fora de `step`, paridade de escala em modo medidor (`0..10`, `7.5 / 10` em `Gallery` e view vinculada) e fórmula formatada em moeda EUR com parênteses, além de traduções `en`/`es` em `PropertySettings`.
- **`src/core/vault/compatibility.test.ts`:**
  - Amplia o caso de esquema compatível com propriedades `currency`, `percent` e `scale` com `precision`, `locale`, `negativeStyle`, `min`, `max` e `step`.

---

## 3. Comandos Executados e Resultados Reais

Execução completa de `npm run check` em `C:\Users\clove\Projetos\Morrow Public Fork-worktrees\e003-2.3`:
- `npm run typecheck` (`tsc -p tsconfig.json`): **PASS** (exit `0`).
- `npm run lint` (`eslint .`): **PASS** (exit `0`, zero erros e warnings).
- `npm test` (`vitest run`): **PASS** (exit `0`) — **63 arquivos de teste passados (63)**, **475 testes passados (475)**, 0 falhos, 0 pulados.
- `npm run build:web` (`tsc -p tsconfig.json && vite build && npm run build:mcp`): **PASS** (exit `0`; `4625` módulos transformados no renderer; `467` módulos transformados no MCP, `dist-mcp/index.js` `1,986.15 kB` | gzip `546.67 kB`).

---

## 4. Limitações e Lacunas Honestas

1. **Ambiente sintético (`happy-dom`):** os testes de UI e persistência foram executados em `happy-dom` com `MemoryVault` + `VaultRepository` + `WorkspaceSession`, sem abertura do aplicativo desktop nem de cofres reais do usuário.
2. **Edição de `percent` no input:** o `<input type="number">` na origem e na view vinculada edita o valor bruto armazenado (ex.: `0.25` para `25%`) em alinhamento com `min`/`max`/`step` armazenados (ex.: `step: 0.05` para `5%`), sem multiplicação implícita por `100` na caixa de entrada.
