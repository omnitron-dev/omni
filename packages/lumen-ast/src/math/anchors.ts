/**
 * Deep-linking Anchor Generator for Mathematical Environments
 */

import { DocumentAnchors } from '../ast/document-anchors.js';
import type { MathEnvType, MathEnvironmentAttributes } from './environments.js';

export function generateMathAnchor(
  envType: MathEnvType,
  attrs: MathEnvironmentAttributes,
  index: number,
  existingAnchors: Set<string>
): string {
  // Standalone callers can delete entries between calls. Only the parser
  // owns an append-only namespace and can safely reuse its suffix cursors.
  return new DocumentAnchors(existingAnchors).math(envType, attrs, index);
}
