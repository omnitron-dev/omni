/**
 * Source-only inspection for the Xec check-scans worklist. Attribute each
 * effect to its enclosing declaration, even through callbacks or templates.
 */
import ts from 'typescript';

const operations = new Set(['stopContainer', 'removeContainer', 'deleteFrom', 'rmSync', 'unlinkSync', 'unlink', 'rm']);
const embedded = /\b(?:delete\s+from\s+|rm\s+-[a-z]*r[a-z]*\s|(?:fs|fsp|io)\.(?:promises\.)?(?:rm|unlink)(?:Sync)?\s*\()/i;
const nameOf = node => ts.isIdentifier(node) ? node.text
  : ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
    ? node.argumentExpression.text : undefined;

function destructive(call, aliases) {
  const name = nameOf(call.expression);
  if (operations.has(name) || (ts.isIdentifier(call.expression) && aliases.has(name))) return true;
  if (name !== 'kill') return false;
  // process.kill(pid, 0) probes for existence without delivering a signal.
  const [pid, signal] = call.arguments;
  return !(pid && signal && ts.isNumericLiteral(signal) && Number(signal.text) === 0);
}

export function sitesIn(relPath, source) {
  const file = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  if (file.parseDiagnostics.length) throw Error('Cannot audit invalid TypeScript in ' + relPath);
  const found = new Set(), aliases = new Set();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !/^(?:node:)?fs(?:\/promises)?$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) if (operations.has(binding.propertyName?.text)) aliases.add(binding.name.text);
    }
  }
  function visit(node, scope) {
    if (ts.isConstructorDeclaration(node)) scope = 'constructor';
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
      scope = node.name.getText(file);
    }
    if (scope === '(top level)' && (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node))) {
      scope = node.name.getText(file);
    }
    if ((ts.isCallExpression(node) && destructive(node, aliases)) ||
      (ts.isArrayLiteralExpression(node) && node.elements.some(el => ts.isStringLiteral(el) && el.text === 'rm')) ||
      ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && embedded.test(node.text))) {
      found.add(relPath + '::' + scope);
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(file, '(top level)');
  return [...found];
}
