export interface LumenDiagramMessages {
  diagram: string;
  source: string;
  loading: string;
  unavailable: string;
  fit: string;
  readable: string;
}

const messages: Record<string, LumenDiagramMessages> = {
  en: { diagram: 'Diagram', source: 'Diagram source', loading: 'Rendering diagram…', unavailable: 'Diagram unavailable',
    fit: 'Fit diagram', readable: 'Readable size' },
  ru: { diagram: 'Диаграмма', source: 'Исходный код диаграммы', loading: 'Строим диаграмму…', unavailable: 'Не удалось отобразить диаграмму',
    fit: 'Вписать целиком', readable: 'Читаемый размер' },
  uk: { diagram: 'Діаграма', source: 'Вихідний код діаграми', loading: 'Будуємо діаграму…', unavailable: 'Не вдалося відобразити діаграму',
    fit: 'Показати повністю', readable: 'Зручний розмір' },
  de: { diagram: 'Diagramm', source: 'Quelltext des Diagramms', loading: 'Diagramm wird erstellt…', unavailable: 'Diagramm nicht verfügbar',
    fit: 'Ganzes Diagramm', readable: 'Lesbare Größe' },
  es: { diagram: 'Diagrama', source: 'Código fuente del diagrama', loading: 'Generando el diagrama…', unavailable: 'Diagrama no disponible',
    fit: 'Ver diagrama completo', readable: 'Tamaño de lectura' },
  fr: { diagram: 'Diagramme', source: 'Code source du diagramme', loading: 'Création du diagramme…', unavailable: 'Diagramme indisponible',
    fit: 'Voir le diagramme entier', readable: 'Taille de lecture' },
  ja: { diagram: '図', source: '図のソースコード', loading: '図を描画しています…', unavailable: '図を表示できません',
    fit: '図全体を表示', readable: '読みやすいサイズ' },
  zh: { diagram: '图表', source: '图表源代码', loading: '正在渲染图表…', unavailable: '无法显示图表',
    fit: '显示完整图表', readable: '适合阅读的大小' },
};

export function getLumenDiagramMessages(locale: string, overrides?: Partial<LumenDiagramMessages>): LumenDiagramMessages {
  const language = new Intl.Locale(locale).language;
  return { ...(Object.hasOwn(messages, language) ? messages[language] : messages.en), ...overrides };
}
