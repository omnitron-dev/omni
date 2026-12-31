export {
  ResearchDocument,
  defineResearchWidget,
  defaultResearchLabels,
  type ResearchDocumentProps,
  type ResearchWidgets,
  type ResearchLabels,
} from './document.js';
export { ResearchDiagram } from './diagram.js';
export type {
  ResearchDocumentHandle,
  ResearchSelectionOptions,
  ResearchSourceRange,
  ResearchTextProjector,
} from './selection.js';
export { parseResearchMarkdown, researchLimits, type ResearchDocumentData, type ResearchDiagnostic } from './parse.js';
export {
  createResearchArticle,
  createResearchArticleAsync,
  researchArticleLimits,
  type ResearchArticleIndex,
  type ResearchArticleHeading,
  type ResearchArticleOptions,
  type ResearchArticlePage,
} from './article.js';
export { ResearchArticle, type ResearchArticleProps, defaultResearchArticleLabels } from './article-view.js';
export { ResearchComparison, type ResearchComparisonProps } from './comparison.js';
export { createResearchQuoteMapper, type ResearchChange, type ResearchRevision } from './changes.js';
