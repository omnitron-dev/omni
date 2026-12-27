import { parseExpressionAt, type AnyNode, type Expression, type Program } from 'acorn';
import { checkCli, entryImports, registrySdk, syntax } from './registry-cli-syntax.js';

type Statement = Program['body'][number];

function expression(text: string) {
  return syntax(parseExpressionAt(text, 0, { ecmaVersion: 'latest', sourceType: 'module' }));
}

function constant(node: Statement | undefined, name: string) {
  checkCli(node?.type === 'VariableDeclaration' && node.kind === 'const' && node.declarations.length === 1,
    'expected single const declaration');
  const decl = node.declarations[0]!;
  checkCli(decl.id.type === 'Identifier' && decl.id.name === name && decl.init, 'invalid CLI constant');
  return decl.init;
}

function fields(node: Expression) {
  checkCli(node.type === 'ObjectExpression', 'expected literal options');
  const result = new Map<string, Expression>();
  for (const item of node.properties) {
    checkCli(item.type === 'Property' && item.key.type === 'Identifier' && !item.computed && !item.method &&
      item.kind === 'init' && !result.has(item.key.name), 'invalid or duplicate option');
    result.set(item.key.name, item.value);
  }
  return result;
}

function readString(node: Expression | undefined): string {
  checkCli(node?.type === 'Literal' && typeof node.value === 'string' && node.raw?.slice(1, -1) === node.value,
    'expected literal CLI setting');
  return node.value;
}

const directory = expression("new URL('./migrations', import.meta.url)");
const command = expression("process.argv.slice(2).find(arg => arg !== '--' && arg !== '--no-checksums')?.replace(/^--/, '') ?? 'up'");
const guard = expression("!Number(process.exitCode) && action !== 'down'");
const connection = expression('new Kysely({dialect: new PostgresDialect({pool})})');
const close = expression('await db.destroy()');
const defaults = new Map<string, string | number>([
  ['defaultHost', 'localhost'], ['defaultPort', 5432], ['defaultUser', 'postgres'], ['defaultPassword', 'postgres'],
]);

// A second connection is optional. When used it must use the same five
// environment keys and fallbacks as the locked CLI, never a different URL.
const connectionFields = new Map(['host', 'port', 'user', 'password', 'database'].map(field => {
  const key = 'process.env[`${envPrefix}__' + field.toUpperCase() + '`]';
  const fallback = field === 'database' ? 'defaultDatabase' : 'options.default' + field[0]!.toUpperCase() + field.slice(1);
  return [field, expression(field === 'port'
    ? 'Number.parseInt(' + key + ' ?? String(' + fallback + '), 10)' : key + ' ?? ' + fallback)];
}));

function pool(node: Expression) {
  checkCli(node.type === 'NewExpression' && syntax(node.callee) === expression('pg.Pool') &&
    node.arguments.length === 1 && node.arguments[0]?.type === 'ObjectExpression', 'invalid connection');
  const options = fields(node.arguments[0]);
  checkCli(options.size === connectionFields.size + 2 && syntax(options.get('max')) === expression('1'),
    'invalid connection settings');
  const timeout = options.get('connectionTimeoutMillis');
  checkCli(timeout?.type === 'Literal' && typeof timeout.value === 'number' && Number.isSafeInteger(timeout.value) &&
    timeout.value > 0 && timeout.value <= 60_000, 'invalid connection timeout');
  for (const [field, expected] of connectionFields)
    checkCli(syntax(options.get(field)) === expected, 'connection differs from CLI');
}

function postPhase(rest: Statement[], allowed: Set<AnyNode>) {
  const action = constant(rest[0], 'action');
  checkCli(syntax(action) === command, 'invalid CLI argument access');
  allowed.add(action);
  const block = rest[1];
  checkCli(rest.length === 2 && block?.type === 'IfStatement' && !block.alternate && syntax(block.test) === guard &&
    block.consequent.type === 'BlockStatement', 'unguarded post-migration phase');
  allowed.add(block.test);
  const [first, second, work] = block.consequent.body;
  const client = constant(first, 'pool');
  pool(client);
  allowed.add(client);
  checkCli(syntax(constant(second, 'db')) === connection && block.consequent.body.length === 3 &&
    work?.type === 'TryStatement' && !work.handler && work.finalizer?.body.length === 1 &&
    work.finalizer.body[0]?.type === 'ExpressionStatement' &&
    syntax(work.finalizer.body[0].expression) === close, 'invalid connection lifetime');
}

export function inspectEntry(program: Program, imports: Map<string, string[]>, allowed: Set<AnyNode>) {
  const start = entryImports(program, allowed);
  checkCli(imports.size === start && imports.has(registrySdk), 'missing canonical CLI import');
  const statements = program.body.slice(start);
  const extended = statements[0]?.type === 'VariableDeclaration';
  const call = statements[extended ? 3 : 0];
  checkCli(call?.type === 'ExpressionStatement' && call.expression.type === 'AwaitExpression' &&
    call.expression.argument.type === 'CallExpression', 'expected top-level await of the CLI');
  const { callee, arguments: args, optional } = call.expression.argument;
  checkCli(callee.type === 'Identifier' && callee.name === 'runMigrationCli' && !optional &&
    args.length === 1 && args[0] && args[0].type !== 'SpreadElement', 'invalid CLI invocation');
  allowed.add(callee);
  const options = fields(extended ? constant(statements[2], 'options') : args[0]);
  const url = options.get('migrationsDir');
  checkCli(url?.type === 'NewExpression' && url.arguments[0]?.type === 'Literal' &&
    readString(url.arguments[0]) === './migrations' && syntax(url) === directory, 'invalid migration directory');
  allowed.add(url);
  const envPrefix = readString(extended ? constant(statements[0], 'envPrefix') : options.get('envPrefix'));
  const defaultDatabase = readString(extended ? constant(statements[1], 'defaultDatabase') : options.get('defaultDatabase'));
  checkCli(/^[a-z][a-z0-9_-]{0,62}$/.test(defaultDatabase) &&
    envPrefix === defaultDatabase.toUpperCase().replace(/-/g, '_') + '__DATABASE', 'invalid database identity');
  if (!extended && options.has('afterMigrationPrefix')) {
    const prefix = fields(options.get('afterMigrationPrefix')!);
    const through = readString(prefix.get('through'));
    const run = prefix.get('run'), verify = options.get('afterMigration');
    checkCli(statements.length === 1 && imports.size === 2 && options.size === 5 &&
      prefix.size === 2 && /^\d+_[a-zA-Z0-9_-]+$/.test(through) &&
      run?.type === 'Identifier' && verify?.type === 'Identifier' && run.name !== verify.name &&
      [...imports].some(([path, names]) => path.startsWith('./') && names.length === 2 &&
        names.includes(run.name) && names.includes(verify.name)),
    'expected a named migration prefix and two distinct imported hooks');
    return { envPrefix, defaultDatabase, through };
  }
  if (!extended) {
    checkCli(statements.length === 1 && imports.size === 1 && options.size === 3, 'unaccounted CLI inputs');
  } else {
    checkCli(args[0].type === 'Identifier' && args[0].name === 'options' && options.size === defaults.size + 3 &&
      syntax(options.get('envPrefix')) === expression('envPrefix') &&
      syntax(options.get('defaultDatabase')) === expression('defaultDatabase') &&
      imports.has('pg') && imports.get('kysely')?.length === 2, 'invalid extended CLI options');
    for (const [name, value] of defaults) {
      const field = options.get(name);
      checkCli(field?.type === 'Literal' && field.value === value, 'mismatched connection default');
    }
    postPhase(statements.slice(4), allowed);
  }
  return { envPrefix, defaultDatabase };
}
