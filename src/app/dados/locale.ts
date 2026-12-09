import type { PolarisDadosFilterOperator } from '../../core/polarisDadosView';
import type { DatabaseProviderContext } from '../plugins/providerApi';

export type SupportedLocale = DatabaseProviderContext['locale'];

export interface ProviderMessages {
  readonly region: string;
  readonly table: string;
  readonly editCell: (property: string, row: string) => string;
  readonly editorCell: (property: string, row: string) => string;
  readonly save: string;
  readonly cancel: string;
  readonly retry: string;
  readonly blank: string;
  readonly missing: string;
  readonly trueValue: string;
  readonly falseValue: string;
  readonly checkboxInitialMissing: string;
  readonly checkboxInitialNull: string;
  readonly checkboxWillSave: (value: string) => string;
  readonly checkboxDraftValue: (value: string) => string;
  readonly loading: string;
  readonly noDatabase: string;
  readonly readonly: string;
  readonly saving: string;
  readonly saved: string;
  readonly pendingFlushRetry: string;
  readonly saveError: (detail: string) => string;
  readonly staleDraft: string;
  readonly invalidNumber: string;
  readonly invalidTextLength: string;
  readonly details: string;
  readonly nothingToUndo: string;
  readonly nothingToRedo: string;
  readonly formulaError: string;
  readonly viewSettings: string;
  readonly options: string;
  readonly openSource: string;
  readonly hideTitle: string;
  readonly collapseView: string;
  readonly expandView: string;
  readonly layoutLabel: string;
  readonly layoutTable: string;
  readonly layoutList: string;
  readonly layoutGallery: string;
  readonly searchRows: string;
  readonly clearFilters: string;
  readonly activeFilters: (count: number) => string;
  readonly linkedViewRegion: string;
  readonly emptyRows: string;
  readonly undoView: string;
  readonly redoView: string;
  readonly removeUnavailableColumns: string;
  readonly viewTitleLabel: string;
  readonly rowTitleColumn: string;
  readonly columnPriority: string;
  readonly columnPriorityHint: string;
  readonly moveUp: string;
  readonly moveDown: string;
  readonly filterLabel: string;
  readonly filterNone: string;
  readonly filterPropertyLabel: string;
  readonly filterValueLabel: string;
  readonly unavailableProperty: string;
  readonly filterUnavailable: string;
  readonly unavailableColumnReferences: string;
  readonly viewNoUndo: string;
  readonly viewNoRedo: string;
  readonly viewNoChanges: string;
  readonly unsupportedViewApi: string;
  readonly viewHistoryError: (detail: string) => string;
  readonly viewDraftStale: string;
  readonly viewResolveDraft: string;
  readonly insertViewCommand: string;
  readonly insertViewSlashTitle: string;
  readonly insertViewSlashDescription: string;
  readonly insertViewKeywords: string;
  readonly pickerTitle: string;
  readonly pickerSourceLabel: string;
  readonly pickerChooseSource: string;
  readonly pickerNoSources: string;
  readonly pickerInsert: string;
  readonly pickerRecapture: string;
  readonly pickerCancel: string;
  readonly pickerTargetCaptured: string;
  readonly pickerTargetUnavailable: string;
  readonly pickerSourceMissing: string;
  readonly pickerSourceUnsupported: string;
  readonly pickerSourceReadonly: string;
  readonly pickerApiUnsupported: string;
  readonly pickerDocumentChanged: string;
  readonly pickerSelectionChanged: string;
  readonly pickerTargetChanged: string;
  readonly pickerSessionChanged: string;
  readonly pickerSessionClosed: string;
  readonly pickerOwnerEnded: string;
  readonly pickerReadOnly: string;
  readonly pickerInsertRejected: string;
  readonly pickerAlreadyUsed: string;
  readonly pickerInsertFailed: string;
  readonly defaultViewSuffix: string;
  readonly unnamedDatabase: string;
  readonly inlineFormulaResult: string;
  readonly inlineFormulaEdit: string;
  readonly inlineFormulaTrue: string;
  readonly inlineFormulaFalse: string;
  readonly inlineFormulaNotConfigured: string;
  readonly inlineFormulaUnsupported: string;
  readonly inlineFormulaErrorDetail: (detail: string) => string;
  readonly dependencies: string;
  readonly changeSource: string;
  readonly removeThisView: string;
  readonly dependenciesTitle: string;
  readonly dependenciesLinkedViews: string;
  readonly dependenciesOfficialEmbeds: string;
  readonly dependenciesRelations: string;
  readonly dependenciesFormulas: string;
  readonly dependenciesNone: string;
  readonly dependenciesCurrentTag: string;
  readonly dependenciesProtectedTag: string;
  readonly dependenciesMissingTag: string;
  readonly dependenciesSourceSummary: (title: string, rows: number, props: number) => string;
  readonly sourceTargetLabel: string;
  readonly sourceConfirmChange: string;
  readonly sourceCompatibleHint: (title: string) => string;
  readonly sourceSameNotice: string;
  readonly sourceBlockedHost: string;
  readonly sourceBlockedProtected: (title: string) => string;
  readonly sourceBlockedNotDatabase: (title: string) => string;
  readonly sourceBlockedMissing: string;
  readonly sourceBlockedIncompatible: (reasons: readonly string[]) => string;
  readonly sourceNoOtherDatabases: string;
  readonly sourceChangedNotice: (title: string) => string;
  readonly removeViewTitle: string;
  readonly removeViewImpactSummary: (viewTitle: string, hostTitle: string, sourceTitle: string) => string;
  readonly removeViewSiblingsPreserved: (count: number) => string;
  readonly removeViewConfirm: string;
  readonly removeViewBlockedHost: string;
  readonly clearQuickFilter: string;
  readonly clearSavedFilters: string;
  readonly savedFiltersCount: (count: number) => string;
  readonly quickFilterActive: string;
  readonly filterGroupsTitle: string;
  readonly filterCombinatorLabel: string;
  readonly filterCombinatorAnd: string;
  readonly filterCombinatorOr: string;
  readonly filterGroupLabel: (index: number) => string;
  readonly filterAddGroup: string;
  readonly filterRemoveGroup: string;
  readonly filterAddRule: string;
  readonly filterRemoveRule: string;
  readonly filterOperatorLabel: string;
  readonly filterOpLabels: Readonly<Record<PolarisDadosFilterOperator, string>>;
  readonly columnsSection: string;
  readonly columnVisibleLabel: string;
  readonly showAllColumns: string;
  readonly hideColumn: string;
  readonly moveColumnLeft: string;
  readonly moveColumnRight: string;
  readonly columnResizeLabel: (column: string) => string;
  readonly columnAlignLabel: string;
  readonly alignLeft: string;
  readonly alignCenter: string;
  readonly alignRight: string;
  readonly columnWrapLabel: string;
  readonly wrapText: string;
  readonly nowrapText: string;
  readonly columnActionsLabel: (column: string) => string;
  readonly columnWidthLabel: string;
  readonly resetColumnWidth: string;
  readonly frozenColumnsLabel: string;
  readonly frozenNone: string;
  readonly frozenFirst: string;
  readonly frozenCount: (count: number) => string;
  readonly rowHeightLabel: string;
  readonly rowHeightCompact: string;
  readonly rowHeightNormal: string;
  readonly rowHeightTall: string;
  readonly expandCell: (column: string, row: string) => string;
  readonly collapseCell: (column: string, row: string) => string;
  readonly displayPropertyIndicator: string;
  readonly contactLabel: (property: string) => string;
  readonly contactLabelPlaceholder: string;
  readonly clearValue: string;
  readonly checkboxClear: string;
  readonly choiceSearchPlaceholder: string;
  readonly choiceNoOptions: string;
  readonly numberBelowMin: (property: string, min: number) => string;
  readonly numberAboveMax: (property: string, max: number) => string;
  readonly numberInvalidStep: (property: string, step: number) => string;
  readonly invalidDate: (property: string) => string;
  readonly invalidDateTime: (property: string) => string;
  readonly invalidDuration: (property: string) => string;
  readonly durationTooLarge: (property: string) => string;
  readonly durationPlaceholder: string;
  readonly missingFile: string;
  readonly missingFileTitle: (path: string) => string;
  readonly fileSearchPlaceholder: string;
  readonly imageSearchPlaceholder: string;
  readonly fileNoMatches: string;
  readonly openVaultFile: (name: string) => string;
  readonly invalidVaultFilePath: (property: string) => string;
  readonly richEdit: string;
  readonly richView: string;
  readonly richClose: string;
  readonly richReadonlyBadge: string;
  readonly richEmpty: string;
  readonly richAddParagraph: string;
  readonly richAddBulletList: string;
  readonly richAddOrderedList: string;
  readonly richAddImage: string;
  readonly richAddLink: string;
  readonly richParagraphPlaceholder: string;
  readonly richListPlaceholder: string;
  readonly richLinkLabel: string;
  readonly richLinkUrl: string;
  readonly richInsertLink: string;
  readonly richImagePath: string;
  readonly richImageAlt: string;
  readonly richPreview: string;
  readonly richRemoveBlock: string;
  readonly richUnsafeLink: string;
  readonly richUnsafeImage: string;
  readonly richTooLong: string;
  readonly richUnsupported: string;
  readonly richUploadImage: string;
  readonly cellsCopied: (count: number) => string;
  readonly cellsCleared: (count: number) => string;
  readonly fillHandle: string;
  readonly fillCopy: string;
  readonly fillSequence: string;
  readonly fillApply: string;
  readonly fillCancel: string;
  readonly fillPreview: (count: number) => string;
  readonly fillApplied: (count: number) => string;
  readonly fillUnavailable: string;
  readonly fillStale: string;
  readonly cellsPasted: (count: number) => string;
  readonly pasteRefused: string;
  readonly relationOpenTarget: (label: string) => string;
  readonly relationMissingTarget: (target: string) => string;
}

const MESSAGES: Record<SupportedLocale, ProviderMessages> = {
  pt: {
    region: 'Polaris Dados',
    table: 'Polaris Dados',
    editCell: (property, row) => `Editar ${property} de ${row}`,
    editorCell: (property, row) => `${property} de ${row}`,
    save: 'Salvar',
    cancel: 'Cancelar',
    retry: 'Tentar novamente',
    blank: 'Vazio',
    missing: 'Ausente',
    trueValue: 'Verdadeiro',
    falseValue: 'Falso',
    checkboxInitialMissing: 'O valor está ausente; escolha um valor antes de salvar.',
    checkboxInitialNull: 'O valor é nulo; escolha um valor antes de salvar.',
    checkboxWillSave: (value) => `Salvar vai gravar ${value}.`,
    checkboxDraftValue: (value) => `Rascunho: ${value}.`,
    loading: 'Carregando dados…',
    noDatabase: 'Os dados deste banco não estão disponíveis.',
    readonly: 'Somente leitura.',
    saving: 'Salvando alterações…',
    saved: 'Alterações salvas.',
    pendingFlushRetry:
      'Uma alteração já aplicada em memória ainda precisa ser gravada. Tente novamente para concluir.',
    saveError: () => 'Não foi possível salvar as alterações.',
    staleDraft: 'Os dados mudaram. Cancele e abra a célula novamente para editar a versão atual.',
    invalidNumber: 'Informe um número finito antes de salvar. Use Cancelar para descartar o rascunho.',
    invalidTextLength: 'O texto deve ter no máximo 10.000 caracteres. O rascunho foi mantido.',
    details: 'Detalhes',
    nothingToUndo: 'Não há alteração para desfazer.',
    nothingToRedo: 'Não há alteração para refazer.',
    formulaError: 'Erro de fórmula',
    viewSettings: 'Configurar visualização',
    options: 'Opções',
    openSource: 'Abrir origem',
    hideTitle: 'Ocultar título',
    collapseView: 'Recolher visualização',
    expandView: 'Expandir visualização',
    layoutLabel: 'Layout',
    layoutTable: 'Tabela',
    layoutList: 'Lista',
    layoutGallery: 'Galeria',
    searchRows: 'Buscar linhas',
    clearFilters: 'Limpar filtros',
    activeFilters: (count) => `Filtros ativos: ${count}`,
    linkedViewRegion: 'Visualização vinculada',
    emptyRows: 'Nenhuma linha encontrada.',
    undoView: 'Desfazer configuração',
    redoView: 'Refazer configuração',
    removeUnavailableColumns: 'Remover referências indisponíveis',
    viewTitleLabel: 'Título da visualização',
    rowTitleColumn: 'Título da linha',
    columnPriority: 'Prioridade das colunas',
    columnPriorityHint: 'As colunas não priorizadas continuam visíveis na ordem do banco.',
    moveUp: 'Mover acima',
    moveDown: 'Mover abaixo',
    filterLabel: 'Filtro numérico mínimo',
    filterNone: 'Sem filtro',
    filterPropertyLabel: 'Propriedade numérica',
    filterValueLabel: 'Limite mínimo',
    unavailableProperty: 'Coluna indisponível (preservada)',
    filterUnavailable:
      'O filtro aponta para uma coluna ausente ou não numérica. Todas as linhas continuam visíveis até reparar a referência.',
    unavailableColumnReferences:
      'Há referências de coluna indisponíveis. Elas serão preservadas até serem reparadas explicitamente.',
    viewNoUndo: 'Não há configuração para desfazer.',
    viewNoRedo: 'Não há configuração para refazer.',
    viewNoChanges: 'Sem alterações.',
    unsupportedViewApi: 'Esta visualização usa uma versão de API que o Polaris Dados não suporta.',
    viewHistoryError: () => 'Não foi possível atualizar o histórico desta visualização.',
    viewDraftStale: 'A configuração mudou. Cancele este rascunho e reabra a configuração atual.',
    viewResolveDraft: 'Conclua o rascunho aberto antes de desfazer ou refazer.',
    insertViewCommand: 'Polaris Dados: inserir visualização vinculada',
    insertViewSlashTitle: 'Inserir visualização do Polaris Dados',
    insertViewSlashDescription: 'Escolha um banco Polaris Dados e insira uma visualização vinculada.',
    insertViewKeywords: 'polaris dados tabela banco visualização vinculada',
    pickerTitle: 'Inserir visualização vinculada',
    pickerSourceLabel: 'Banco de origem',
    pickerChooseSource: 'Selecione um banco do Polaris Dados.',
    pickerNoSources: 'Nenhum banco legível e editável do Polaris Dados está disponível.',
    pickerInsert: 'Inserir visualização',
    pickerRecapture: 'Recapturar ponto na nota',
    pickerCancel: 'Cancelar',
    pickerTargetCaptured: 'Ponto de inserção capturado. Escolha um banco e insira quando estiver pronto.',
    pickerTargetUnavailable: 'Não há um editor de nota elegível. Abra a nota desejada e recapture o ponto.',
    pickerSourceMissing: 'O banco selecionado não está mais disponível. Escolha outro banco.',
    pickerSourceUnsupported: 'O banco selecionado não é compatível com o Polaris Dados neste momento.',
    pickerSourceReadonly:
      'O banco está somente leitura ou há um conflito de salvamento. Resolva isso e tente novamente.',
    pickerApiUnsupported: 'Esta versão da API do Morrow não pode inserir visualizações do Polaris Dados.',
    pickerDocumentChanged: 'A nota mudou depois da captura. Revise o destino e recapture o ponto.',
    pickerSelectionChanged: 'A seleção mudou depois da captura. Recapture o ponto de inserção.',
    pickerTargetChanged: 'O destino mudou depois da captura. Recapture o ponto na nota desejada.',
    pickerSessionChanged: 'A sessão da nota mudou. Abra a nota desejada e recapture o ponto.',
    pickerSessionClosed: 'A sessão da nota foi encerrada. Abra outra nota e recapture o ponto.',
    pickerOwnerEnded: 'O plugin foi encerrado. Reative-o para inserir uma visualização.',
    pickerReadOnly: 'Morrow está em modo somente leitura. Não é possível inserir agora.',
    pickerInsertRejected: 'O editor recusou a inserção. O texto e o histórico da nota foram preservados.',
    pickerAlreadyUsed: 'Este ponto de inserção já foi usado. Recapture antes de tentar novamente.',
    pickerInsertFailed:
      'Não foi possível inserir a visualização. O ponto foi liberado; recapture para tentar novamente.',
    defaultViewSuffix: 'visualização',
    unnamedDatabase: 'Banco de dados',
    inlineFormulaResult: 'Resultado da fórmula',
    inlineFormulaEdit: 'Editar fórmula',
    inlineFormulaTrue: 'Sim',
    inlineFormulaFalse: 'Não',
    inlineFormulaNotConfigured: 'Fórmula sem configuração',
    inlineFormulaUnsupported: 'Não foi possível calcular este formato; o texto original foi preservado.',
    inlineFormulaErrorDetail: (detail) => `Erro de fórmula: ${detail}. O texto original foi preservado.`,
    dependencies: 'Dependências',
    changeSource: 'Mudar fonte',
    removeThisView: 'Remover esta visualização',
    dependenciesTitle: 'Mapa de dependências',
    dependenciesLinkedViews: 'Visualizações vinculadas',
    dependenciesOfficialEmbeds: 'Incorporações oficiais',
    dependenciesRelations: 'Relações dependentes',
    dependenciesFormulas: 'Fórmulas dependentes',
    dependenciesNone: 'Nenhuma dependência adicional encontrada.',
    dependenciesCurrentTag: 'atual',
    dependenciesProtectedTag: 'protegido',
    dependenciesMissingTag: 'ausente',
    dependenciesSourceSummary: (title, rows, props) => `${title} · ${rows} linhas · ${props} propriedades`,
    sourceTargetLabel: 'Banco de destino',
    sourceConfirmChange: 'Confirmar troca de fonte',
    sourceCompatibleHint: (title) =>
      `Compatível com “${title}”. Apenas esta visualização será conectada ao novo banco; linhas e outras visualizações permanecem intactas.`,
    sourceSameNotice: 'Esta visualização já usa este banco como origem.',
    sourceBlockedHost: 'A nota hospedeira está protegida ou em modo somente leitura.',
    sourceBlockedProtected: (title) =>
      `Troca recusada: o banco de destino “${title}” está protegido ou ilegível.`,
    sourceBlockedNotDatabase: (title) => `Troca recusada: “${title}” não é um banco de dados.`,
    sourceBlockedMissing: 'Troca recusada: o banco de destino não existe ou está na lixeira.',
    sourceBlockedIncompatible: (reasons) => `Troca recusada por incompatibilidade: ${reasons.join(' ')}`,
    sourceNoOtherDatabases: 'Nenhum outro banco de dados disponível.',
    sourceChangedNotice: (title) => `Fonte alterada para “${title}”.`,
    removeViewTitle: 'Remover esta visualização',
    removeViewImpactSummary: (viewTitle, hostTitle, sourceTitle) =>
      `Remove apenas o bloco “${viewTitle}” da nota “${hostTitle}”. As linhas, o esquema e as fórmulas de “${sourceTitle}” permanecem 100% intactos.`,
    removeViewSiblingsPreserved: (count) =>
      `${count} outra(s) visualização(ões) ou incorporação(ões) deste banco também permanecem intactas.`,
    removeViewConfirm: 'Confirmar remoção',
    removeViewBlockedHost:
      'Não é possível remover esta visualização porque a nota hospedeira está protegida ou em modo somente leitura.',
    clearQuickFilter: 'Limpar filtro rápido',
    clearSavedFilters: 'Limpar filtros salvos',
    savedFiltersCount: (count) => `Filtros salvos: ${count}`,
    quickFilterActive: 'Filtro rápido ativo',
    filterGroupsTitle: 'Grupos de filtro salvos (E / OU)',
    filterCombinatorLabel: 'Combinar grupos com',
    filterCombinatorAnd: 'E (AND)',
    filterCombinatorOr: 'OU (OR)',
    filterGroupLabel: (index) => `Grupo ${index}`,
    filterAddGroup: 'Adicionar grupo',
    filterRemoveGroup: 'Remover grupo',
    filterAddRule: 'Adicionar regra',
    filterRemoveRule: 'Remover regra',
    filterOperatorLabel: 'Operador',
    filterOpLabels: {
      contains: 'Contém',
      not_contains: 'Não contém',
      eq: 'Igual a',
      neq: 'Diferente de',
      gt: 'Maior que',
      gte: 'Maior ou igual a',
      lt: 'Menor que',
      lte: 'Menor ou igual a',
      before: 'Antes de',
      after: 'Depois de',
      is_true: 'Marcado',
      is_false: 'Desmarcado',
      is_empty: 'Está vazio',
      is_not_empty: 'Não está vazio',
    },
    columnsSection: 'Colunas da visualização',
    columnVisibleLabel: 'Visível',
    showAllColumns: 'Mostrar todas as colunas',
    hideColumn: 'Ocultar coluna',
    moveColumnLeft: 'Mover coluna para a esquerda',
    moveColumnRight: 'Mover coluna para a direita',
    columnResizeLabel: (column) => `Redimensionar coluna ${column}`,
    columnAlignLabel: 'Alinhamento',
    alignLeft: 'Esquerda',
    alignCenter: 'Centro',
    alignRight: 'Direita',
    columnWrapLabel: 'Quebra de texto',
    wrapText: 'Quebrar texto',
    nowrapText: 'Linha única',
    columnActionsLabel: (column) => `Opções da coluna ${column}`,
    columnWidthLabel: 'Largura (px)',
    resetColumnWidth: 'Redefinir largura',
    frozenColumnsLabel: 'Colunas congeladas',
    frozenNone: 'Nenhuma',
    frozenFirst: 'A primeira coluna',
    frozenCount: (count) => `As primeiras ${count} colunas`,
    rowHeightLabel: 'Altura da linha',
    rowHeightCompact: 'Compacta',
    rowHeightNormal: 'Normal',
    rowHeightTall: 'Alta',
    expandCell: (column, row) => `Expandir ${column} de ${row}`,
    collapseCell: (column, row) => `Recolher ${column} de ${row}`,
    displayPropertyIndicator: 'Propriedade de exibição',
    contactLabel: (property) => `Rótulo opcional de ${property}`,
    contactLabelPlaceholder: 'Rótulo opcional',
    clearValue: 'Limpar',
    checkboxClear: 'Limpar para vazio',
    choiceSearchPlaceholder: 'Filtrar opções',
    choiceNoOptions: 'Nenhuma opção disponível.',
    numberBelowMin: (property, min) => `${property} deve ser no mínimo ${min}.`,
    numberAboveMax: (property, max) => `${property} deve ser no máximo ${max}.`,
    numberInvalidStep: (property, step) => `${property} deve usar passos de ${step}.`,
    invalidDate: (property) => `${property} deve ser uma data válida (AAAA-MM-DD).`,
    invalidDateTime: (property) => `${property} deve ser uma data e hora válida.`,
    invalidDuration: (property) =>
      `${property} deve ser uma duração válida e não negativa (ex.: 1h 30m, 90m, 01:30:00).`,
    durationTooLarge: (property) => `${property} excede a duração máxima suportada.`,
    durationPlaceholder: 'ex.: 1h 30m, 90m, 01:30:00',
    missingFile: 'Arquivo ausente',
    missingFileTitle: (path) => `Arquivo ausente no cofre: ${path}`,
    fileSearchPlaceholder: 'Buscar arquivos no cofre…',
    imageSearchPlaceholder: 'Buscar imagens no cofre…',
    fileNoMatches: 'Nenhum arquivo correspondente neste cofre.',
    openVaultFile: (name) => `Abrir ${name}`,
    invalidVaultFilePath: (property) => `${property} deve ser um caminho relativo válido dentro do cofre atual.`,
    richEdit: 'Editar conteúdo rico',
    richView: 'Visualizar conteúdo rico',
    richClose: 'Fechar',
    richReadonlyBadge: 'Somente leitura',
    richEmpty: 'Conteúdo rico vazio',
    richAddParagraph: 'Parágrafo',
    richAddBulletList: 'Lista com marcadores',
    richAddOrderedList: 'Lista numerada',
    richAddImage: 'Imagem do cofre',
    richAddLink: 'Link',
    richParagraphPlaceholder: 'Escreva o parágrafo (suporta [rótulo](https://...))…',
    richListPlaceholder: 'Um item por linha…',
    richLinkLabel: 'Rótulo do link',
    richLinkUrl: 'URL do link',
    richInsertLink: 'Inserir link',
    richImagePath: 'Caminho da imagem no cofre',
    richImageAlt: 'Texto alternativo (opcional)',
    richPreview: 'Pré-visualização',
    richRemoveBlock: 'Remover bloco',
    richUnsafeLink: 'Apenas links http:, https:, mailto: e tel: são permitidos (javascript:, data: e file: são bloqueados).',
    richUnsafeImage: 'A imagem deve ser um caminho válido de imagem dentro do cofre atual.',
    richTooLong: 'O conteúdo rico deve ter no máximo 10.000 caracteres.',
    richUnsupported: 'O conteúdo rico contém um bloco não suportado.',
    richUploadImage: 'Enviar do dispositivo',
    cellsCopied: (count) =>
      count === 1 ? '1 célula copiada.' : `${count} células copiadas.`,
    cellsCleared: (count) =>
      count === 1 ? '1 célula limpa.' : `${count} células limpas.`,
    fillHandle: 'Preencher células',
    fillCopy: 'Copiar padrão',
    fillSequence: 'Continuar série',
    fillApply: 'Aplicar preenchimento',
    fillCancel: 'Cancelar preenchimento',
    fillPreview: (count) => `Prévia: ${count} célula(s).`,
    fillApplied: (count) => `${count} célula(s) preenchida(s).`,
    fillUnavailable: 'Este intervalo não pode ser preenchido com segurança.',
    fillStale: 'Os dados ou a visualização mudaram. Cancele e refaça a prévia.',
    cellsPasted: (count) =>
      count === 1 ? '1 célula colada.' : `${count} células coladas.`,
    pasteRefused: 'Não foi possível colar os dados nesta seleção.',
    relationOpenTarget: (label) => `Abrir ${label}`,
    relationMissingTarget: (target) => `Destino ausente: ${target}`,
  },
  en: {
    region: 'Polaris Data',
    table: 'Polaris Data',
    editCell: (property, row) => `Edit ${property} for ${row}`,
    editorCell: (property, row) => `${property} for ${row}`,
    save: 'Save',
    cancel: 'Cancel',
    retry: 'Retry',
    blank: 'Blank',
    missing: 'Missing',
    trueValue: 'True',
    falseValue: 'False',
    checkboxInitialMissing: 'The value is missing; choose a value before saving.',
    checkboxInitialNull: 'The value is null; choose a value before saving.',
    checkboxWillSave: (value) => `Save will write ${value}.`,
    checkboxDraftValue: (value) => `Draft: ${value}.`,
    loading: 'Loading data…',
    noDatabase: 'This database data is unavailable.',
    readonly: 'Read only.',
    saving: 'Saving changes…',
    saved: 'Changes saved.',
    pendingFlushRetry: 'A change is staged in memory and still needs saving. Retry to finish.',
    saveError: () => 'Could not save changes.',
    staleDraft: 'The data changed. Cancel and reopen the cell to edit the current version.',
    invalidNumber: 'Enter a finite number before saving. Use Cancel to discard the draft.',
    invalidTextLength: 'Text must be 10,000 characters or fewer. The draft was kept.',
    details: 'Details',
    nothingToUndo: 'There is no change to undo.',
    nothingToRedo: 'There is no change to redo.',
    formulaError: 'Formula error',
    viewSettings: 'View settings',
    options: 'Options',
    openSource: 'Open source',
    hideTitle: 'Hide title',
    collapseView: 'Collapse view',
    expandView: 'Expand view',
    layoutLabel: 'Layout',
    layoutTable: 'Table',
    layoutList: 'List',
    layoutGallery: 'Gallery',
    searchRows: 'Search rows',
    clearFilters: 'Clear filters',
    activeFilters: (count) => `Active filters: ${count}`,
    linkedViewRegion: 'Linked view',
    emptyRows: 'No matching rows.',
    undoView: 'Undo view settings',
    redoView: 'Redo view settings',
    removeUnavailableColumns: 'Remove unavailable references',
    viewTitleLabel: 'View title',
    rowTitleColumn: 'Row title',
    columnPriority: 'Column priority',
    columnPriorityHint: 'Unprioritized columns remain visible in database order.',
    moveUp: 'Move up',
    moveDown: 'Move down',
    filterLabel: 'Minimum numeric filter',
    filterNone: 'No filter',
    filterPropertyLabel: 'Numeric property',
    filterValueLabel: 'Minimum value',
    unavailableProperty: 'Unavailable column (preserved)',
    filterUnavailable:
      'The filter references a missing or non-numeric column. All rows remain visible until the reference is repaired.',
    unavailableColumnReferences:
      'Some column references are unavailable. They will be preserved until explicitly repaired.',
    viewNoUndo: 'There is no view configuration to undo.',
    viewNoRedo: 'There is no view configuration to redo.',
    viewNoChanges: 'No changes.',
    unsupportedViewApi: 'This view uses an API version Polaris Data does not support.',
    viewHistoryError: () => 'Could not update this view’s history.',
    viewDraftStale: 'The configuration changed. Cancel this draft and reopen the current settings.',
    viewResolveDraft: 'Finish the open draft before undoing or redoing.',
    insertViewCommand: 'Polaris Data: insert linked view',
    insertViewSlashTitle: 'Insert Polaris Data view',
    insertViewSlashDescription: 'Choose a Polaris Data database and insert a linked view.',
    insertViewKeywords: 'polaris data table database linked view',
    pickerTitle: 'Insert linked view',
    pickerSourceLabel: 'Source database',
    pickerChooseSource: 'Choose a Polaris Data database.',
    pickerNoSources: 'No readable and editable Polaris Data database is available.',
    pickerInsert: 'Insert view',
    pickerRecapture: 'Recapture note target',
    pickerCancel: 'Cancel',
    pickerTargetCaptured: 'Insertion target captured. Choose a database and insert when ready.',
    pickerTargetUnavailable: 'No eligible note editor is available. Open the target note and recapture.',
    pickerSourceMissing: 'The selected database is no longer available. Choose another database.',
    pickerSourceUnsupported: 'The selected database is not supported by Polaris Data right now.',
    pickerSourceReadonly: 'The database is read only or a save conflict is active. Resolve it and try again.',
    pickerApiUnsupported: 'This Morrow API version cannot insert Polaris Data views.',
    pickerDocumentChanged: 'The note changed after capture. Review the target and recapture.',
    pickerSelectionChanged: 'The selection changed after capture. Recapture the insertion target.',
    pickerTargetChanged: 'The target changed after capture. Recapture the target note.',
    pickerSessionChanged: 'The note session changed. Open the target note and recapture.',
    pickerSessionClosed: 'The note session ended. Open another note and recapture.',
    pickerOwnerEnded: 'The plugin ended. Enable it again to insert a view.',
    pickerReadOnly: 'Morrow is read only. A view cannot be inserted now.',
    pickerInsertRejected: 'The editor refused the insertion. Note text and history were preserved.',
    pickerAlreadyUsed: 'This insertion target was already used. Recapture before trying again.',
    pickerInsertFailed: 'The view could not be inserted. The target was released; recapture to retry.',
    defaultViewSuffix: 'view',
    unnamedDatabase: 'Database',
    inlineFormulaResult: 'Formula result',
    inlineFormulaEdit: 'Edit formula',
    inlineFormulaTrue: 'Yes',
    inlineFormulaFalse: 'No',
    inlineFormulaNotConfigured: 'Formula not configured',
    inlineFormulaUnsupported: 'This result format cannot be calculated; the original text was preserved.',
    inlineFormulaErrorDetail: (detail) => `Formula error: ${detail}. The original text was preserved.`,
    dependencies: 'Dependencies',
    changeSource: 'Change source',
    removeThisView: 'Remove this view',
    dependenciesTitle: 'Dependency map',
    dependenciesLinkedViews: 'Linked views',
    dependenciesOfficialEmbeds: 'Official embeds',
    dependenciesRelations: 'Dependent relations',
    dependenciesFormulas: 'Dependent formulas',
    dependenciesNone: 'No additional dependencies found.',
    dependenciesCurrentTag: 'current',
    dependenciesProtectedTag: 'protected',
    dependenciesMissingTag: 'missing',
    dependenciesSourceSummary: (title, rows, props) => `${title} · ${rows} rows · ${props} properties`,
    sourceTargetLabel: 'Target database',
    sourceConfirmChange: 'Confirm source change',
    sourceCompatibleHint: (title) =>
      `Compatible with “${title}”. Only this view will switch sources; rows and other views remain intact.`,
    sourceSameNotice: 'This view already uses this source database.',
    sourceBlockedHost: 'The host note is protected or read-only.',
    sourceBlockedProtected: (title) =>
      `Source change refused: target database “${title}” is protected or unreadable.`,
    sourceBlockedNotDatabase: (title) => `Source change refused: “${title}” is not a database.`,
    sourceBlockedMissing: 'Source change refused: target database does not exist or is in the trash.',
    sourceBlockedIncompatible: (reasons) => `Source change refused (incompatible): ${reasons.join(' ')}`,
    sourceNoOtherDatabases: 'No other database available.',
    sourceChangedNotice: (title) => `Source changed to “${title}”.`,
    removeViewTitle: 'Remove this view',
    removeViewImpactSummary: (viewTitle, hostTitle, sourceTitle) =>
      `Removes only the “${viewTitle}” block from “${hostTitle}”. All rows, schema, and formulas of “${sourceTitle}” stay 100% intact.`,
    removeViewSiblingsPreserved: (count) =>
      `${count} other view(s) or embed(s) of this database also remain intact.`,
    removeViewConfirm: 'Confirm removal',
    removeViewBlockedHost: 'Cannot remove this view because the host note is protected or read-only.',
    clearQuickFilter: 'Clear quick filter',
    clearSavedFilters: 'Clear saved filters',
    savedFiltersCount: (count) => `Saved filters: ${count}`,
    quickFilterActive: 'Quick filter active',
    filterGroupsTitle: 'Saved filter groups (AND / OR)',
    filterCombinatorLabel: 'Combine groups with',
    filterCombinatorAnd: 'AND',
    filterCombinatorOr: 'OR',
    filterGroupLabel: (index) => `Group ${index}`,
    filterAddGroup: 'Add group',
    filterRemoveGroup: 'Remove group',
    filterAddRule: 'Add rule',
    filterRemoveRule: 'Remove rule',
    filterOperatorLabel: 'Operator',
    filterOpLabels: {
      contains: 'Contains',
      not_contains: 'Does not contain',
      eq: 'Equals',
      neq: 'Not equals',
      gt: 'Greater than',
      gte: 'Greater than or equal',
      lt: 'Less than',
      lte: 'Less than or equal',
      before: 'Before',
      after: 'After',
      is_true: 'Checked',
      is_false: 'Unchecked',
      is_empty: 'Is empty',
      is_not_empty: 'Is not empty',
    },
    columnsSection: 'View columns',
    columnVisibleLabel: 'Visible',
    showAllColumns: 'Show all columns',
    hideColumn: 'Hide column',
    moveColumnLeft: 'Move column left',
    moveColumnRight: 'Move column right',
    columnResizeLabel: (column) => `Resize column ${column}`,
    columnAlignLabel: 'Alignment',
    alignLeft: 'Left',
    alignCenter: 'Center',
    alignRight: 'Right',
    columnWrapLabel: 'Text wrap',
    wrapText: 'Wrap text',
    nowrapText: 'Single line',
    columnActionsLabel: (column) => `Column options for ${column}`,
    columnWidthLabel: 'Width (px)',
    resetColumnWidth: 'Reset width',
    frozenColumnsLabel: 'Frozen columns',
    frozenNone: 'None',
    frozenFirst: 'The first column',
    frozenCount: (count) => `The first ${count} columns`,
    rowHeightLabel: 'Row height',
    rowHeightCompact: 'Compact',
    rowHeightNormal: 'Normal',
    rowHeightTall: 'Tall',
    expandCell: (column, row) => `Expand ${column} for ${row}`,
    collapseCell: (column, row) => `Collapse ${column} for ${row}`,
    displayPropertyIndicator: 'Display property',
    contactLabel: (property) => `Optional label for ${property}`,
    contactLabelPlaceholder: 'Optional label',
    clearValue: 'Clear',
    checkboxClear: 'Clear to empty',
    choiceSearchPlaceholder: 'Filter options',
    choiceNoOptions: 'No options available.',
    numberBelowMin: (property, min) => `${property} must be at least ${min}.`,
    numberAboveMax: (property, max) => `${property} must be at most ${max}.`,
    numberInvalidStep: (property, step) => `${property} must use steps of ${step}.`,
    invalidDate: (property) => `${property} must be a valid calendar date (YYYY-MM-DD).`,
    invalidDateTime: (property) => `${property} must be a valid date and time.`,
    invalidDuration: (property) =>
      `${property} must be a valid non-negative duration (e.g. 1h 30m, 90m, 01:30:00).`,
    durationTooLarge: (property) => `${property} exceeds the maximum supported duration.`,
    durationPlaceholder: 'e.g. 1h 30m, 90m, 01:30:00',
    missingFile: 'Missing file',
    missingFileTitle: (path) => `Missing file in vault: ${path}`,
    fileSearchPlaceholder: 'Search vault files…',
    imageSearchPlaceholder: 'Search vault images…',
    fileNoMatches: 'No matching files in this vault.',
    openVaultFile: (name) => `Open ${name}`,
    invalidVaultFilePath: (property) => `${property} must be a valid relative path inside the current vault.`,
    richEdit: 'Edit rich content',
    richView: 'View rich content',
    richClose: 'Close',
    richReadonlyBadge: 'Read only',
    richEmpty: 'Empty rich content',
    richAddParagraph: 'Paragraph',
    richAddBulletList: 'Bullet list',
    richAddOrderedList: 'Numbered list',
    richAddImage: 'Vault image',
    richAddLink: 'Link',
    richParagraphPlaceholder: 'Write paragraph text (supports [label](https://...))…',
    richListPlaceholder: 'One item per line…',
    richLinkLabel: 'Link label',
    richLinkUrl: 'Link URL',
    richInsertLink: 'Insert link',
    richImagePath: 'Vault image path',
    richImageAlt: 'Alt text (optional)',
    richPreview: 'Preview',
    richRemoveBlock: 'Remove block',
    richUnsafeLink: 'Only http:, https:, mailto:, and tel: links are allowed (javascript:, data:, and file: are blocked).',
    richUnsafeImage: 'Image must be a valid image path inside the current vault.',
    richTooLong: 'Rich content must be at most 10,000 characters.',
    richUnsupported: 'Rich content contains an unsupported block.',
    richUploadImage: 'Upload from device',
    cellsCopied: (count) => (count === 1 ? '1 cell copied.' : `${count} cells copied.`),
    cellsCleared: (count) => (count === 1 ? '1 cell cleared.' : `${count} cells cleared.`),
    fillHandle: 'Fill cells',
    fillCopy: 'Copy pattern',
    fillSequence: 'Continue series',
    fillApply: 'Apply fill',
    fillCancel: 'Cancel fill',
    fillPreview: (count) => `Preview: ${count} cell(s).`,
    fillApplied: (count) => `${count} cell(s) filled.`,
    fillUnavailable: 'This range cannot be filled safely.',
    fillStale: 'The data or view changed. Cancel and preview again.',
    cellsPasted: (count) => (count === 1 ? '1 cell pasted.' : `${count} cells pasted.`),
    pasteRefused: 'The clipboard data cannot be pasted into this selection.',
    relationOpenTarget: (label) => `Open ${label}`,
    relationMissingTarget: (target) => `Missing target: ${target}`,
  },
  es: {
    region: 'Polaris Datos',
    table: 'Polaris Datos',
    editCell: (property, row) => `Editar ${property} para ${row}`,
    editorCell: (property, row) => `${property} para ${row}`,
    save: 'Guardar',
    cancel: 'Cancelar',
    retry: 'Reintentar',
    blank: 'Vacío',
    missing: 'Ausente',
    trueValue: 'Verdadero',
    falseValue: 'Falso',
    checkboxInitialMissing: 'El valor está ausente; elige un valor antes de guardar.',
    checkboxInitialNull: 'El valor es nulo; elige un valor antes de guardar.',
    checkboxWillSave: (value) => `Guardar escribirá ${value}.`,
    checkboxDraftValue: (value) => `Borrador: ${value}.`,
    loading: 'Cargando datos…',
    noDatabase: 'Los datos de esta base no están disponibles.',
    readonly: 'Solo lectura.',
    saving: 'Guardando cambios…',
    saved: 'Cambios guardados.',
    pendingFlushRetry:
      'Hay un cambio aplicado en memoria que aún debe guardarse. Vuelve a intentarlo para terminar.',
    saveError: () => 'No se pudieron guardar los cambios.',
    staleDraft: 'Los datos cambiaron. Cancela y vuelve a abrir la celda para editar la versión actual.',
    invalidNumber: 'Introduce un número finito antes de guardar. Usa Cancelar para descartar el borrador.',
    invalidTextLength: 'El texto debe tener como máximo 10.000 caracteres. Se conservó el borrador.',
    details: 'Detalles',
    nothingToUndo: 'No hay cambios para deshacer.',
    nothingToRedo: 'No hay cambios para rehacer.',
    formulaError: 'Error de fórmula',
    viewSettings: 'Configurar vista',
    options: 'Opciones',
    openSource: 'Abrir origen',
    hideTitle: 'Ocultar título',
    collapseView: 'Contraer vista',
    expandView: 'Expandir vista',
    layoutLabel: 'Diseño',
    layoutTable: 'Tabla',
    layoutList: 'Lista',
    layoutGallery: 'Galería',
    searchRows: 'Buscar filas',
    clearFilters: 'Limpiar filtros',
    activeFilters: (count) => `Filtros activos: ${count}`,
    linkedViewRegion: 'Vista vinculada',
    emptyRows: 'No hay filas que coincidan.',
    undoView: 'Deshacer configuración',
    redoView: 'Rehacer configuración',
    removeUnavailableColumns: 'Eliminar referencias no disponibles',
    viewTitleLabel: 'Título de la vista',
    rowTitleColumn: 'Título de fila',
    columnPriority: 'Prioridad de columnas',
    columnPriorityHint: 'Las columnas sin prioridad siguen visibles en el orden de la base.',
    moveUp: 'Mover arriba',
    moveDown: 'Mover abajo',
    filterLabel: 'Filtro numérico mínimo',
    filterNone: 'Sin filtro',
    filterPropertyLabel: 'Propiedad numérica',
    filterValueLabel: 'Valor mínimo',
    unavailableProperty: 'Columna no disponible (conservada)',
    filterUnavailable:
      'El filtro apunta a una columna ausente o no numérica. Todas las filas seguirán visibles hasta reparar la referencia.',
    unavailableColumnReferences:
      'Hay referencias de columna no disponibles. Se conservarán hasta repararlas explícitamente.',
    viewNoUndo: 'No hay configuración de vista para deshacer.',
    viewNoRedo: 'No hay configuración de vista para rehacer.',
    viewNoChanges: 'Sin cambios.',
    unsupportedViewApi: 'Esta vista usa una versión de API que Polaris Datos no admite.',
    viewHistoryError: () => 'No se pudo actualizar el historial de esta vista.',
    viewDraftStale:
      'La configuración cambió. Cancela este borrador y vuelve a abrir la configuración actual.',
    viewResolveDraft: 'Termina el borrador abierto antes de deshacer o rehacer.',
    insertViewCommand: 'Polaris Datos: insertar vista vinculada',
    insertViewSlashTitle: 'Insertar vista de Polaris Datos',
    insertViewSlashDescription: 'Elige una base de Polaris Datos e inserta una vista vinculada.',
    insertViewKeywords: 'polaris datos tabla base vista vinculada',
    pickerTitle: 'Insertar vista vinculada',
    pickerSourceLabel: 'Base de origen',
    pickerChooseSource: 'Elige una base de Polaris Datos.',
    pickerNoSources: 'No hay ninguna base de Polaris Datos legible y editable disponible.',
    pickerInsert: 'Insertar vista',
    pickerRecapture: 'Volver a capturar el punto en la nota',
    pickerCancel: 'Cancelar',
    pickerTargetCaptured: 'Punto de inserción capturado. Elige una base e inserta cuando quieras.',
    pickerTargetUnavailable: 'No hay un editor de nota elegible. Abre la nota deseada y vuelve a capturar.',
    pickerSourceMissing: 'La base seleccionada ya no está disponible. Elige otra base.',
    pickerSourceUnsupported: 'Polaris Datos no admite la base seleccionada en este momento.',
    pickerSourceReadonly:
      'La base es de solo lectura o hay un conflicto de guardado. Resuélvelo e inténtalo de nuevo.',
    pickerApiUnsupported: 'Esta versión de la API de Morrow no puede insertar vistas de Polaris Datos.',
    pickerDocumentChanged: 'La nota cambió después de la captura. Revisa el destino y vuelve a capturarlo.',
    pickerSelectionChanged: 'La selección cambió después de la captura. Vuelve a capturar el destino.',
    pickerTargetChanged: 'El destino cambió después de la captura. Vuelve a capturar la nota deseada.',
    pickerSessionChanged: 'La sesión de la nota cambió. Abre la nota deseada y vuelve a capturar.',
    pickerSessionClosed: 'La sesión de la nota terminó. Abre otra nota y vuelve a capturar.',
    pickerOwnerEnded: 'El plugin terminó. Actívalo de nuevo para insertar una vista.',
    pickerReadOnly: 'Morrow está en modo de solo lectura. No se puede insertar ahora.',
    pickerInsertRejected:
      'El editor rechazó la inserción. Se preservaron el texto y el historial de la nota.',
    pickerAlreadyUsed: 'Este punto de inserción ya se usó. Vuelve a capturarlo antes de intentarlo otra vez.',
    pickerInsertFailed:
      'No se pudo insertar la vista. Se liberó el destino; vuelve a capturarlo para reintentar.',
    defaultViewSuffix: 'vista',
    unnamedDatabase: 'Base de datos',
    inlineFormulaResult: 'Resultado de la fórmula',
    inlineFormulaEdit: 'Editar fórmula',
    inlineFormulaTrue: 'Sí',
    inlineFormulaFalse: 'No',
    inlineFormulaNotConfigured: 'Fórmula sin configurar',
    inlineFormulaUnsupported: 'No se pudo calcular este formato; se conservó el texto original.',
    inlineFormulaErrorDetail: (detail) => `Error de fórmula: ${detail}. Se conservó el texto original.`,
    dependencies: 'Dependencias',
    changeSource: 'Cambiar origen',
    removeThisView: 'Quitar esta vista',
    dependenciesTitle: 'Mapa de dependencias',
    dependenciesLinkedViews: 'Vistas vinculadas',
    dependenciesOfficialEmbeds: 'Incrustaciones oficiales',
    dependenciesRelations: 'Relaciones dependientes',
    dependenciesFormulas: 'Fórmulas dependientes',
    dependenciesNone: 'No se encontraron dependencias adicionales.',
    dependenciesCurrentTag: 'actual',
    dependenciesProtectedTag: 'protegida',
    dependenciesMissingTag: 'ausente',
    dependenciesSourceSummary: (title, rows, props) => `${title} · ${rows} filas · ${props} propiedades`,
    sourceTargetLabel: 'Base de destino',
    sourceConfirmChange: 'Confirmar cambio de origen',
    sourceCompatibleHint: (title) =>
      `Compatible con “${title}”. Solo esta vista cambiará de origen; las filas y demás vistas permanecen intactas.`,
    sourceSameNotice: 'Esta vista ya utiliza esta base como origen.',
    sourceBlockedHost: 'La nota anfitriona está protegida o en modo de solo lectura.',
    sourceBlockedProtected: (title) =>
      `Cambio rechazado: la base de destino “${title}” está protegida o ilegible.`,
    sourceBlockedNotDatabase: (title) => `Cambio rechazado: “${title}” no es una base de datos.`,
    sourceBlockedMissing: 'Cambio rechazado: la base de destino no existe o está en la papelera.',
    sourceBlockedIncompatible: (reasons) => `Cambio rechazado por incompatibilidad: ${reasons.join(' ')}`,
    sourceNoOtherDatabases: 'No hay otra base de datos disponible.',
    sourceChangedNotice: (title) => `Origen cambiado a “${title}”.`,
    removeViewTitle: 'Quitar esta vista',
    removeViewImpactSummary: (viewTitle, hostTitle, sourceTitle) =>
      `Quita solo el bloque “${viewTitle}” de la nota “${hostTitle}”. Las filas, el esquema y las fórmulas de “${sourceTitle}” permanecen 100% intactos.`,
    removeViewSiblingsPreserved: (count) =>
      `Otras ${count} vista(s) o incrustación(es) de esta base también permanecen intactas.`,
    removeViewConfirm: 'Confirmar eliminación',
    removeViewBlockedHost:
      'No se puede quitar esta vista porque la nota anfitriona está protegida o en modo de solo lectura.',
    clearQuickFilter: 'Limpiar filtro rápido',
    clearSavedFilters: 'Limpiar filtros guardados',
    savedFiltersCount: (count) => `Filtros guardados: ${count}`,
    quickFilterActive: 'Filtro rápido activo',
    filterGroupsTitle: 'Grupos de filtros guardados (Y / O)',
    filterCombinatorLabel: 'Combinar grupos con',
    filterCombinatorAnd: 'Y (AND)',
    filterCombinatorOr: 'O (OR)',
    filterGroupLabel: (index) => `Grupo ${index}`,
    filterAddGroup: 'Añadir grupo',
    filterRemoveGroup: 'Quitar grupo',
    filterAddRule: 'Añadir regla',
    filterRemoveRule: 'Quitar regla',
    filterOperatorLabel: 'Operador',
    filterOpLabels: {
      contains: 'Contiene',
      not_contains: 'No contiene',
      eq: 'Igual a',
      neq: 'Distinto de',
      gt: 'Mayor que',
      gte: 'Mayor o igual que',
      lt: 'Menor que',
      lte: 'Menor o igual que',
      before: 'Antes de',
      after: 'Después de',
      is_true: 'Marcado',
      is_false: 'Desmarcado',
      is_empty: 'Está vacío',
      is_not_empty: 'No está vacío',
    },
    columnsSection: 'Columnas de la vista',
    columnVisibleLabel: 'Visible',
    showAllColumns: 'Mostrar todas las columnas',
    hideColumn: 'Ocultar columna',
    moveColumnLeft: 'Mover columna a la izquierda',
    moveColumnRight: 'Mover columna a la derecha',
    columnResizeLabel: (column) => `Redimensionar columna ${column}`,
    columnAlignLabel: 'Alineación',
    alignLeft: 'Izquierda',
    alignCenter: 'Centro',
    alignRight: 'Derecha',
    columnWrapLabel: 'Ajuste de texto',
    wrapText: 'Ajustar texto',
    nowrapText: 'Una línea',
    columnActionsLabel: (column) => `Opciones de la columna ${column}`,
    columnWidthLabel: 'Ancho (px)',
    resetColumnWidth: 'Restablecer ancho',
    frozenColumnsLabel: 'Columnas congeladas',
    frozenNone: 'Ninguna',
    frozenFirst: 'La primera columna',
    frozenCount: (count) => `Las primeras ${count} columnas`,
    rowHeightLabel: 'Altura de fila',
    rowHeightCompact: 'Compacta',
    rowHeightNormal: 'Normal',
    rowHeightTall: 'Alta',
    expandCell: (column, row) => `Expandir ${column} para ${row}`,
    collapseCell: (column, row) => `Contraer ${column} para ${row}`,
    displayPropertyIndicator: 'Propiedad de visualización',
    contactLabel: (property) => `Etiqueta opcional de ${property}`,
    contactLabelPlaceholder: 'Etiqueta opcional',
    clearValue: 'Limpiar',
    checkboxClear: 'Limpiar a vacío',
    choiceSearchPlaceholder: 'Filtrar opciones',
    choiceNoOptions: 'No hay opciones disponibles.',
    numberBelowMin: (property, min) => `${property} debe ser al menos ${min}.`,
    numberAboveMax: (property, max) => `${property} debe ser como máximo ${max}.`,
    numberInvalidStep: (property, step) => `${property} debe usar pasos de ${step}.`,
    invalidDate: (property) => `${property} debe ser una fecha válida (AAAA-MM-DD).`,
    invalidDateTime: (property) => `${property} debe ser una fecha y hora válida.`,
    invalidDuration: (property) =>
      `${property} debe ser una duración válida y no negativa (p. ej., 1h 30m, 90m, 01:30:00).`,
    durationTooLarge: (property) => `${property} excede la duración máxima admitida.`,
    durationPlaceholder: 'p. ej., 1h 30m, 90m, 01:30:00',
    missingFile: 'Archivo ausente',
    missingFileTitle: (path) => `Archivo ausente en el cofre: ${path}`,
    fileSearchPlaceholder: 'Buscar archivos del cofre…',
    imageSearchPlaceholder: 'Buscar imágenes del cofre…',
    fileNoMatches: 'No hay archivos coincidentes en este cofre.',
    openVaultFile: (name) => `Abrir ${name}`,
    invalidVaultFilePath: (property) => `${property} debe ser una ruta relativa válida dentro del cofre actual.`,
    richEdit: 'Editar contenido enriquecido',
    richView: 'Ver contenido enriquecido',
    richClose: 'Cerrar',
    richReadonlyBadge: 'Solo lectura',
    richEmpty: 'Contenido enriquecido vacío',
    richAddParagraph: 'Párrafo',
    richAddBulletList: 'Lista con viñetas',
    richAddOrderedList: 'Lista numerada',
    richAddImage: 'Imagen del cofre',
    richAddLink: 'Enlace',
    richParagraphPlaceholder: 'Escribe el párrafo (admite [etiqueta](https://...))…',
    richListPlaceholder: 'Un elemento por línea…',
    richLinkLabel: 'Etiqueta del enlace',
    richLinkUrl: 'URL del enlace',
    richInsertLink: 'Insertar enlace',
    richImagePath: 'Ruta de imagen en el cofre',
    richImageAlt: 'Texto alternativo (opcional)',
    richPreview: 'Vista previa',
    richRemoveBlock: 'Eliminar bloque',
    richUnsafeLink: 'Solo se permiten enlaces http:, https:, mailto: y tel: (javascript:, data: y file: están bloqueados).',
    richUnsafeImage: 'La imagen debe ser una ruta de imagen válida dentro del cofre actual.',
    richTooLong: 'El contenido enriquecido debe tener como máximo 10.000 caracteres.',
    richUnsupported: 'El contenido enriquecido contiene un bloque no compatible.',
    richUploadImage: 'Subir desde el dispositivo',
    cellsCopied: (count) =>
      count === 1 ? '1 celda copiada.' : `${count} celdas copiadas.`,
    cellsCleared: (count) =>
      count === 1 ? '1 celda limpiada.' : `${count} celdas limpiadas.`,
    fillHandle: 'Rellenar celdas',
    fillCopy: 'Copiar patrón',
    fillSequence: 'Continuar serie',
    fillApply: 'Aplicar relleno',
    fillCancel: 'Cancelar relleno',
    fillPreview: (count) => `Vista previa: ${count} celda(s).`,
    fillApplied: (count) => `${count} celda(s) rellenada(s).`,
    fillUnavailable: 'Este rango no se puede rellenar de forma segura.',
    fillStale: 'Los datos o la vista cambiaron. Cancela y vuelve a previsualizar.',
    cellsPasted: (count) =>
      count === 1 ? '1 celda pegada.' : `${count} celdas pegadas.`,
    pasteRefused: 'No se pueden pegar los datos del portapapeles en esta selección.',
    relationOpenTarget: (label) => `Abrir ${label}`,
    relationMissingTarget: (target) => `Destino ausente: ${target}`,
  },
};

export function providerMessages(locale: SupportedLocale): ProviderMessages {
  return MESSAGES[locale];
}
