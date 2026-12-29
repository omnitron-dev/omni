/** Accessible names and visible text use the same locale, including error states. */
export interface LumenSearchMessages {
  dialog: string;
  query: string;
  placeholder: string;
  close: string;
  source: string;
  local: string;
  semantic: string;
  loading: string;
  unavailable: string;
  localError: string;
  semanticError: string;
  prompt: string;
  hint: string;
  matches: string;
  translationMissing?: string;
  sectionMissing?: string;
  results: string;
  navigate: string;
  open: string;
  dismiss: string;
  resultCount: (count: number) => string;
  noResults: (query: string) => string;
}

type Catalog = Omit<Required<LumenSearchMessages>, 'resultCount'> & {
  counts: { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>;
};

const catalogs: Record<string, Catalog> = {
  en: {
    translationMissing: 'Translation missing', sectionMissing: 'Section unavailable',
    dialog: 'Search documentation', query: 'Search query', placeholder: 'Search documentation...', close: 'Close search',
    source: 'Search source', local: 'Local Docs', semantic: 'Semantic AI',
    loading: 'Searching…', unavailable: 'Search unavailable',
    localError: 'Local search index is unavailable. Try again when the connection is restored.',
    semanticError: 'Search service unavailable',
    prompt: 'Type to search the documentation', hint: 'Search by topic, API name or phrase.',
    matches: 'Search matches', results: 'Search results', navigate: 'Navigate', open: 'Open', dismiss: 'Close',
    counts: { one: '# result', other: '# results' }, noResults: q => `No results found for "${q}".`,
  },
  ru: {
    translationMissing: 'Нет перевода', sectionMissing: 'Раздел недоступен',
    dialog: 'Поиск по документации', query: 'Поисковый запрос', placeholder: 'Найти в документации…', close: 'Закрыть поиск',
    source: 'Источник поиска', local: 'Документация', semantic: 'Смысловой поиск',
    loading: 'Идёт поиск…', unavailable: 'Поиск недоступен',
    localError: 'Не удалось загрузить поисковый индекс. Проверьте соединение и повторите попытку.',
    semanticError: 'Сервис поиска недоступен. Попробуйте ещё раз.',
    prompt: 'Введите запрос для поиска по документации', hint: 'Ищите по теме, названию API или фразе.',
    matches: 'Совпадения', results: 'Результаты поиска', navigate: 'Выбрать', open: 'Открыть', dismiss: 'Закрыть',
    counts: { one: '# результат', few: '# результата', other: '# результатов' },
    noResults: q => `По запросу «${q}» ничего не найдено.`,
  },
  uk: {
    translationMissing: 'Немає перекладу', sectionMissing: 'Розділ недоступний',
    dialog: 'Пошук у документації', query: 'Пошуковий запит', placeholder: 'Знайти в документації…', close: 'Закрити пошук',
    source: 'Джерело пошуку', local: 'Документація', semantic: 'Семантичний пошук',
    loading: 'Пошук…', unavailable: 'Пошук недоступний',
    localError: 'Не вдалося завантажити пошуковий індекс. Перевірте з’єднання та повторіть спробу.',
    semanticError: 'Сервіс пошуку недоступний. Спробуйте ще раз.',
    prompt: 'Введіть запит для пошуку в документації', hint: 'Шукайте за темою, назвою API або фразою.',
    matches: 'Збіги', results: 'Результати пошуку', navigate: 'Вибрати', open: 'Відкрити', dismiss: 'Закрити',
    counts: { one: '# результат', few: '# результати', other: '# результатів' },
    noResults: q => `За запитом «${q}» нічого не знайдено.`,
  },
  de: {
    translationMissing: 'Übersetzung fehlt', sectionMissing: 'Abschnitt nicht verfügbar',
    dialog: 'Dokumentation durchsuchen', query: 'Suchanfrage', placeholder: 'Dokumentation durchsuchen…', close: 'Suche schließen',
    source: 'Suchquelle', local: 'Dokumentation', semantic: 'Semantische Suche',
    loading: 'Suche läuft…', unavailable: 'Suche nicht verfügbar',
    localError: 'Der Suchindex konnte nicht geladen werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.',
    semanticError: 'Der Suchdienst ist derzeit nicht verfügbar. Bitte versuchen Sie es erneut.',
    prompt: 'Suchbegriff eingeben', hint: 'Suchen Sie nach einem Thema, API-Namen oder Ausdruck.',
    matches: 'Treffer', results: 'Suchergebnisse', navigate: 'Auswählen', open: 'Öffnen', dismiss: 'Schließen',
    counts: { one: '# Ergebnis', other: '# Ergebnisse' }, noResults: q => `Keine Ergebnisse für „${q}“.`,
  },
  es: {
    translationMissing: 'Sin traducción', sectionMissing: 'Sección no disponible',
    dialog: 'Buscar en la documentación', query: 'Consulta de búsqueda', placeholder: 'Buscar en la documentación…', close: 'Cerrar búsqueda',
    source: 'Fuente de búsqueda', local: 'Documentación', semantic: 'Búsqueda semántica',
    loading: 'Buscando…', unavailable: 'Búsqueda no disponible',
    localError: 'No se pudo cargar el índice. Comprueba la conexión y vuelve a intentarlo.',
    semanticError: 'El servicio de búsqueda no está disponible. Inténtalo de nuevo.',
    prompt: 'Escribe para buscar en la documentación', hint: 'Busca por tema, nombre de API o frase.',
    matches: 'Coincidencias', results: 'Resultados de búsqueda', navigate: 'Seleccionar', open: 'Abrir', dismiss: 'Cerrar',
    counts: { one: '# resultado', other: '# resultados' }, noResults: q => `No hay resultados para «${q}».`,
  },
  fr: {
    translationMissing: 'Traduction manquante', sectionMissing: 'Section indisponible',
    dialog: 'Rechercher dans la documentation', query: 'Requête de recherche', placeholder: 'Rechercher dans la documentation…', close: 'Fermer la recherche',
    source: 'Source de recherche', local: 'Documentation', semantic: 'Recherche sémantique',
    loading: 'Recherche en cours…', unavailable: 'Recherche indisponible',
    localError: 'Impossible de charger l’index. Vérifiez votre connexion et réessayez.',
    semanticError: 'Le service de recherche est indisponible. Veuillez réessayer.',
    prompt: 'Saisissez votre recherche', hint: 'Recherchez un sujet, un nom d’API ou une expression.',
    matches: 'Correspondances', results: 'Résultats de recherche', navigate: 'Sélectionner', open: 'Ouvrir', dismiss: 'Fermer',
    counts: { one: '# résultat', other: '# résultats' }, noResults: q => `Aucun résultat pour «\u00a0${q}\u00a0».`,
  },
  ja: {
    translationMissing: '未翻訳', sectionMissing: 'セクションを表示できません',
    dialog: 'ドキュメントを検索', query: '検索キーワード', placeholder: 'ドキュメントを検索…', close: '検索を閉じる',
    source: '検索対象', local: 'ドキュメント', semantic: 'セマンティック検索',
    loading: '検索中…', unavailable: '検索できません',
    localError: '検索インデックスを読み込めません。接続を確認してもう一度お試しください。',
    semanticError: '検索サービスを利用できません。もう一度お試しください。',
    prompt: '検索キーワードを入力してください', hint: 'トピック、API 名、フレーズで検索できます。',
    matches: '一致項目', results: '検索結果', navigate: '選択', open: '開く', dismiss: '閉じる',
    counts: { other: '検索結果 # 件' }, noResults: q => `「${q}」に一致する結果はありません。`,
  },
  zh: {
    translationMissing: '暂无翻译', sectionMissing: '章节不可用',
    dialog: '搜索文档', query: '搜索关键词', placeholder: '搜索文档…', close: '关闭搜索',
    source: '搜索来源', local: '文档', semantic: '语义搜索',
    loading: '正在搜索…', unavailable: '搜索不可用',
    localError: '无法加载搜索索引。请检查网络连接后重试。',
    semanticError: '搜索服务不可用，请重试。',
    prompt: '输入关键词搜索文档', hint: '可按主题、API 名称或短语搜索。',
    matches: '匹配项', results: '搜索结果', navigate: '选择', open: '打开', dismiss: '关闭',
    counts: { other: '# 条结果' }, noResults: q => `没有找到与“${q}”匹配的结果。`,
  },
};

export function getLumenSearchMessages(locale: string, overrides?: Partial<LumenSearchMessages>): Required<LumenSearchMessages> {
  const language = new Intl.Locale(locale).language;
  const supported = Object.hasOwn(catalogs, language);
  const { counts, ...text } = supported ? catalogs[language] : catalogs.en;
  const plural = new Intl.PluralRules(supported ? locale : 'en');
  const number = new Intl.NumberFormat(locale);
  return {
    ...text,
    resultCount: count => (counts[plural.select(count)] ?? counts.other).replace('#', number.format(count)),
    ...overrides,
    translationMissing: overrides?.translationMissing ?? text.translationMissing,
    sectionMissing: overrides?.sectionMissing ?? text.sectionMissing,
  };
}
