import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream, readFileSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [directory, mode] = process.argv.slice(2);
if (!directory || (mode && mode !== '--expect-unsupported')) {
  throw new Error('Usage: node scripts/ci/check-runtime-consumer.mjs <npm-consumer-directory> [--expect-unsupported]');
}
const consumer = realpathSync(directory);
const require = createRequire(path.join(consumer, 'package.json'));
const entry = require.resolve('@omnitron-dev/omnitron');
assert.ok(entry.startsWith(path.join(consumer, 'node_modules') + path.sep), 'CLI must come from this npm install');
const pkg = path.dirname(path.dirname(entry));
const manifest = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8'));
const cli = path.join(pkg, manifest.bin.omnitron);
const version = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8', cwd: consumer }).trim();
assert.equal(version, manifest.version);

// Bundling each entry separately used to duplicate these exported classes. A
// transport error thrown through the root could fail instanceof at a subpath.
const browserClient = require('@omnitron-dev/netron-browser');
for (const [suffix, names] of [
  ['/client', ['NetronClient', 'HttpClient', 'WebSocketClient']],
  ['/client/backend', ['BackendClient']],
  ['/client/multi-backend', ['MultiBackendClient']],
  ['/client/websocket', ['WebSocketClient']],
  ['/client/http', ['HttpClient']],
  ['/middleware', ['MiddlewarePipeline']],
  ['/errors', ['TransportError']],
]) {
  const subpath = require('@omnitron-dev/netron-browser' + suffix);
  for (const name of names) {
    assert.equal(typeof browserClient[name], 'function', name + ' must be a constructor');
    assert.equal(browserClient[name], subpath[name], suffix + ' must share the ' + name + ' constructor');
  }
}

// Use public package resolution from both kinds of consumer. The CJS hook
// build requires the same ESM browser client that an ESM app imports.
// Its retry policy also requires the shared protocol directly. The browser's
// ESM re-exports must retain the very same constructors and retry table.
const protocol = require('@omnitron-dev/netron-protocol');
const browserErrors = require('@omnitron-dev/netron-browser/errors');
for (const name of ['TitanError', 'ErrorCode', 'isRetryableError']) {
  assert.ok(protocol[name], 'Missing protocol export: ' + name);
  assert.equal(protocol[name], browserErrors[name], 'Shared protocol export: ' + name);
}
assert.equal(protocol.isRetryableError(protocol.ErrorCode.TOO_MANY_REQUESTS), true);
assert.equal(protocol.isRetryableError(protocol.ErrorCode.FORBIDDEN), false);

for (const suffix of ['', '/hooks', '/auth', '/cache', '/devtools', '/test']) {
  assert.ok(Object.keys(require('@omnitron-dev/netron-react' + suffix)).length);
}
assert.ok(require('@omnitron-dev/netron-react/test').createTestClient());
execFileSync(process.execPath, ['--input-type=module', '--eval',
  "import { createTestClient } from '@omnitron-dev/netron-react/test'; createTestClient();",
], { cwd: consumer });
execFileSync(process.execPath, ['--conditions=react-server', '--input-type=module', '--eval',
  "import { hashQueryKey } from '@omnitron-dev/netron-react/cache'; hashQueryKey(['server']);",
], { cwd: consumer });

// Exercise the public extractor from the installed package, with its own
// bundled parser and glob dependencies. No workspace override reaches here.
const { TsMorphExtractor } = await import(pathToFileURL(require.resolve('@omnitron-dev/kb/extractors')).href);
const fixture = mkdtempSync(path.join(os.tmpdir(), 'omnitron-kb-consumer-'));
try {
  mkdirSync(path.join(fixture, 'src'));
  writeFileSync(path.join(fixture, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
    include: ['src/**/*.ts'],
  }));
  writeFileSync(path.join(fixture, 'src/types.ts'), 'export interface Payload { label: string }\n');
  writeFileSync(path.join(fixture, 'src/reader.ts'),
    'import type { Payload } from "./types.js";\nexport class Reader { read(value: Payload): string { return value.label; } }\n');
  const extracted = await new TsMorphExtractor().extract({ packageRoot: fixture,
    packageName: 'consumer-probe', packageVersion: '1.0.0',
    config: { module: 'consumer-probe', name: 'Consumer probe', extract: { decorators: [] } },
  });
  assert.ok(extracted.symbols.some(symbol => symbol.name === 'Reader' && symbol.kind === 'class'));
  assert.ok(extracted.symbols.some(symbol => symbol.name === 'Payload' && symbol.kind === 'interface'));
  assert.deepEqual(Object.keys(extracted.manifest.files).sort(), ['src/reader.ts', 'src/types.ts']);
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

// Exercise the daemon's ordinary journal constructor. Importing the driver
// and invoking the CLI alone both succeed even on the incompatible ABI.
const { LogJournal } = await import(pathToFileURL(path.join(pkg, 'dist/monitoring/log-journal.js')).href);
const open = () => new LogJournal(':memory:');
if (mode === '--expect-unsupported') {
  assert.ok(Number(process.versions.napi) < 10);
  assert.throws(open, /SQLite requires Node-API 10/);
  console.log(`Node ${process.version}: unsupported SQLite runtime refused before native open`);
} else {
  // The installed SDK reader must authenticate its own tarball with its shipped operations.
  const lock = JSON.parse(readFileSync(path.join(consumer, 'package-lock.json'), 'utf8'));
  const locked = lock.packages['node_modules/' + manifest.name];
  assert.match(locked.resolved, /^file:(?:\.\/)?archives\/[^/\\]+\.tgz$/);
  const archive = path.join(consumer, 'archives', path.basename(locked.resolved));
  const { inspectFrameworkArchive } = await import(pathToFileURL(path.join(pkg, 'dist/release/registry-framework.js')).href);
  const inspected = await inspectFrameworkArchive({ name: manifest.name, version, integrity: locked.integrity }, createReadStream(archive));
  assert.equal(inspected.commit, manifest.gitHead);
  const recovery = await import(pathToFileURL(path.join(pkg, 'data/operations/recovery-qualification.js')).href);
  assert.equal(typeof recovery.exercise, 'function');

  const journal = open();
  try {
    journal.put('consumer', { text: 'npm smoke' });
    assert.equal(journal.stats().pending, 1);
    assert.equal(journal.stats().error, null);
  } finally {
    journal.close();
  }
  console.log(`Omnitron ${version}, Node ${process.version}, Node-API ${process.versions.napi}: SQLite journal write/read passed`);
}
