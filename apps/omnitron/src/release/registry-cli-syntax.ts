import { stripTypeScriptTypes } from 'node:module';
import { parse, type AnyNode, type ImportDeclaration, type Program } from 'acorn';

export const registrySdk = '@omnitron-dev/omnitron/migration';
export type RegistryModuleKind = 'entry' | 'migration' | 'helper';

export function checkCli(condition: unknown, reason: string): asserts condition {
  if (!condition) throw Error('Registry migration: ' + reason);
}

// Ignore trivia and literal spellings, retaining template raw strings (visible
// to tags), numeric kinds, regexp source/flags, directives and every statement.
export function syntax(node: unknown): string {
  return JSON.stringify(node, function semanticField(key, value: unknown) {
    if (key === 'start' || key === 'end' || (key === 'raw' && this.type === 'Literal')) return undefined;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') checkCli(Number.isFinite(value), 'non-finite literal');
    return value;
  });
}

/** A non-verbatim TS emit may omit Kysely when the only remaining import
 * from that module is sql. Both programs already passed the loader and
 * binding checks. Keep the same import in place, reject even a single
 * surviving identifier (including in dead code), and compare the full AST. */
export function sameRegistrySyntax(source: Program, output: Program, migration: boolean) {
  const compiled = syntax(output);
  if (syntax(source) === compiled) return true;
  if (!migration) return false;
  const index = source.body.findIndex(s => s.type === 'ImportDeclaration' && s.source.value === 'kysely');
  const input = source.body[index], emitted = output.body[index];
  if (input?.type !== 'ImportDeclaration' || emitted?.type !== 'ImportDeclaration' ||
      input.specifiers.length !== 2 || emitted.specifiers.length !== 1 ||
      emitted.specifiers[0]!.local.name !== 'sql' || !input.specifiers.some(s => s.local.name === 'Kysely')) return false;
  const body = [...source.body];
  body[index] = { ...input, specifiers: input.specifiers.filter(s => s.local.name !== 'Kysely') };
  const normalized = { ...source, body };
  const pending: AnyNode[] = [normalized];
  for (const node of pending) {
    if (node.type === 'Identifier' && node.name === 'Kysely') return false;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) pending.push(value);
    }
  }
  return syntax(normalized) === compiled;
}

const forbidden = new Set(['require', 'createRequire', 'module', 'exports', 'eval', 'Function',
  'global', 'globalThis', '__dirname', '__filename', 'Worker', 'WebAssembly', 'Proxy', 'Reflect',
  'constructor', '__proto__', 'prototype']);

// Inspect nested and dead code, including references in helper modules.
// This proves static input coverage. It is not a JS sandbox or a SQL audit.
export function inspectSyntax(program: Program, admitted: ReadonlySet<AnyNode>, entry: boolean) {
  const pending: AnyNode[] = [program];
  for (const node of pending) {
    if (admitted.has(node)) continue;
    // Once the CLI returned, a follow-up verification can only signal drift.
    // It cannot overwrite a failure with success, or mutate any other field.
    if (entry && node.type === 'AssignmentExpression' && node.operator === '=' &&
        node.left.type === 'MemberExpression' && !node.left.computed && !node.left.optional &&
        node.left.object.type === 'Identifier' && node.left.object.name === 'process' &&
        node.left.property.type === 'Identifier' && node.left.property.name === 'exitCode' &&
        node.right.type === 'Literal' && node.right.value === 2) continue;
    checkCli(node.type !== 'ImportExpression' && node.type !== 'MetaProperty' &&
      node.type !== 'ExportAllDeclaration' && node.type !== 'ExportDefaultDeclaration' &&
      (node.type !== 'ExportNamedDeclaration' || !!node.declaration) &&
      (node.type !== 'Identifier' || (!forbidden.has(node.name) && !['process', 'URL', 'runMigrationCli', 'pg'].includes(node.name))) &&
      (node.type !== 'MemberExpression' || node.property.type !== 'Literal' ||
        typeof node.property.value !== 'string' || !forbidden.has(node.property.value)),
    'unsupported loader or runtime reference');
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) pending.push(value);
    }
  }
}

export function registryModule(bytes: Uint8Array, typescript: boolean): Program {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const code = typescript ? stripTypeScriptTypes(text, { mode: 'strip' }) : text;
    return parse(code, { sourceType: 'module', ecmaVersion: 'latest', allowHashBang: false });
  } catch {
    // Parser diagnostics can include source text, credentials and local paths.
    throw Error('Registry migration: unsupported module syntax or encoding');
  }
}

function external(specifier: string, kind: RegistryModuleKind): string[] {
  switch (specifier) {
    case registrySdk: return kind === 'entry' ? ['runMigrationCli']
      : kind === 'helper' ? ['createMigrationHistory', 'migrationLockKey'] : ['defineSqlMigration'];
    case 'kysely': return kind === 'entry' ? ['Kysely', 'PostgresDialect'] : ['Kysely', 'sql'];
    case 'pg': return kind === 'entry' ? ['pg'] : [];
    case 'bcrypt': return kind === 'migration' ? ['compare', 'hash'] : [];
    case 'node:crypto': return kind === 'migration' ? ['createHash', 'randomBytes'] : [];
    default: return [];
  }
}

export function moduleImports(program: Program, kind: RegistryModuleKind) {
  const imports = new Map<string, string[]>();
  for (const item of program.body) {
    if (item.type !== 'ImportDeclaration') continue;
    const { value, raw } = item.source;
    checkCli(typeof value === 'string' && value.length <= 256 && raw?.slice(1, -1) === value &&
      !item.attributes.length && !imports.has(value), 'invalid or duplicate import');
    const local = value.startsWith('./') || value.startsWith('../');
    const names = local ? undefined : external(value, kind);
    checkCli((local || names?.length) && (item.specifiers.length || (value === 'kysely' && kind === 'migration')),
      'unsupported package or side-effect import');
    const bindings = item.specifiers.map(binding => {
      const name = binding.local.name;
      checkCli((!names || names.includes(name)) && (value === 'pg' ? binding.type === 'ImportDefaultSpecifier'
        : binding.type === 'ImportSpecifier' && binding.imported.type === 'Identifier' && binding.imported.name === name),
      'unsupported import binding');
      return name;
    });
    imports.set(value, bindings);
  }
  return imports;
}

export function entryImports(program: Program, allowed: Set<AnyNode>) {
  const declarations: ImportDeclaration[] = [];
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration') break;
    declarations.push(statement);
    // These bindings are checked by moduleImports. References must be
    // explicitly admitted as the CLI call or the checked pool constructor.
    if (statement.source.value === registrySdk || statement.source.value === 'pg') allowed.add(statement);
  }
  return declarations.length;
}

export function moduleExports(program: Program, imports: Map<string, string[]>, migration?: string) {
  const names = new Set<string>();
  for (const item of program.body) {
    if (item.type !== 'ExportNamedDeclaration') continue;
    const decl = item.declaration;
    if (decl?.type === 'FunctionDeclaration' && decl.id) {
      if (migration) checkCli(['up', 'down'].includes(decl.id.name) && decl.async && !decl.generator,
        'invalid migration function');
      names.add(decl.id.name);
      continue;
    }
    checkCli(decl?.type === 'VariableDeclaration' && decl.kind === 'const', 'invalid exported declaration');
    for (const { id, init } of decl.declarations) {
      checkCli(id.type === 'Identifier' && init, 'invalid exported binding');
      if (migration && id.name === 'migration') {
        checkCli(imports.get(registrySdk)?.includes('defineSqlMigration') &&
          init.type === 'CallExpression' && !init.optional && init.callee.type === 'Identifier' &&
          init.callee.name === 'defineSqlMigration' && init.arguments[0]?.type === 'Literal' &&
          init.arguments[0].value === migration, 'migration identity mismatch');
      } else if (migration && ['up', 'down', 'checksum'].includes(id.name)) {
        const literal = id.name === 'checksum' && init.type === 'Literal' && typeof init.value === 'string';
        checkCli(literal || (names.has('migration') && init.type === 'MemberExpression' &&
          !init.optional && !init.computed && init.object.type === 'Identifier' && init.object.name === 'migration' &&
          init.property.type === 'Identifier' && init.property.name === id.name), 'invalid migration export');
      } else checkCli(!migration, 'unsupported migration export');
      names.add(id.name);
    }
  }
  if (migration) checkCli(names.has('up') && names.has('down'), 'missing up or down');
  return names;
}
