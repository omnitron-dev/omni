import { ExecutionEngine } from '@xec-sh/core';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ReleaseMigrationLedger } from '../shared/dto/project.js';
import { redactDiagnosticText } from '@omnitron-dev/titan/diagnostics';
import { commandFailure } from '../execution/command-failure.js';
import { shellEscape } from '../shared/shell-escape.js';
import { migrationExecutionTimeout, type LocalMigrationTarget } from './migration-target.js';
import { prepareMigrationConfiguration } from '../migration/configuration.js';
import { closureLibraryDirectories, withClosureLibraryPath } from '../release/closure-library-path.js';
import { assertReleaseLoaderEnvironment } from '../release/target-runtime.js';
import { assertReleaseLedger } from '../project/release-ledger.js';

// A remote config can exit successfully before up(), or return a failed
// batch. Confirm its own sealed definitions against the resulting history on
// the same session. Only emit the per-invocation receipt after close succeeds.
function applyAndConfirm(): string {
  return `
const verify=${assertReleaseLedger.toString()};
const connection=await prepared.connect();
if(typeof connection?.close!=='function')throw Error('Migration connection must provide close()');
let applied;
try {
  await connection.db.connection().execute(async db=>{
    const session={...prepared,connect:async()=>({db,close:async()=>{}})};
    applied=await api.executeMigrationOperation(session,{action:'up'});
    if(applied.operation!=='up'||applied.result?.dryRun!==false||!Array.isArray(applied.result.failed)||applied.result.failed.length)
      throw Error('The migration engine did not confirm a complete update');
    const history=await api.executeMigrationOperation(session,{action:'verify'});
    verify({executed:definitions,pending:[]},{...history,definitions},'after');
  });
} finally {await connection.close()}
console.log(JSON.stringify(applied));`;
}

/** The same config adapter on local and remote nodes. The program is resolved from
 * the admitted application's own dependency closure; it uses the public operation
 * API, preserving that config's history, lock and connection ownership. */
export function migrationProcessArguments(target: { script: string; mode?: 'script' | 'config' }, validate = false, confirmation?: string): string[] {
  if (target.mode !== 'config') return [target.script];
  const action = validate ? "console.log(JSON.stringify({name:prepared.name??null,validated:true}));"
    : confirmation ? applyAndConfirm() : "const result=await api.executeMigrationOperation(prepared,{action:'up'});console.log(JSON.stringify(result));";
  return ['--input-type=module', '-e', `import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const file=process.argv[1],url=pathToFileURL(file);
const api=await import(pathToFileURL(createRequire(url).resolve('@omnitron-dev/omnitron/migration')).href);
const {default:config}=await import(url.href);
const prepared=await (${prepareMigrationConfiguration.toString()})(config);
${confirmation ? `const definitions=prepared.migrations.map(({name,checksum})=>({name,checksum}));
if(!definitions.length||definitions.length>2048||new Set(definitions.map(d=>d.name)).size!==definitions.length||
  definitions.some(d=>typeof d.name!=='string'||!d.name||typeof d.checksum!=='string'||!d.checksum.trim()))
  throw Error('Remote migration requires a verifiable history with named checksums');` : ''}
${action}
${confirmation ? `console.log(${JSON.stringify(confirmation)});` : ''}`, target.script];
}

/** SSH carries credentials on stdin; the remote process receives them only as its environment.
 * The deployment execution fence owns the timeout and process group. Do not retry this command. */
export function prepareRemoteMigration(target: { cwd: string; script: string; node?: string; mode?: 'script' | 'config'; validate?: boolean; verifiedRoot?: string }, env: Record<string, string>) {
  const confirmation = target.mode === 'config' ? (target.validate ? 'validated ' : 'verified ') + randomUUID() : undefined;
  const source = `import {spawn} from 'node:child_process';
    const closureLibraryDirectories=${closureLibraryDirectories.toString()};
    let size=0;const chunks=[];
    for await(const chunk of process.stdin){size+=chunk.length;if(size>1024*1024)throw Error('Migration environment input exceeds 1 MiB');chunks.push(chunk)}
    let env;try{env=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw Error('Invalid migration environment input')}
    if(!env||typeof env!=='object'||Array.isArray(env)||Object.entries(env).some(([key,value])=>!/^[_A-Za-z][_A-Za-z0-9]*$/.test(key)||typeof value!=='string'||value.includes('\\0')))throw Error('Invalid migration environment input');
    ${target.verifiedRoot ? `const assertReleaseLoaderEnvironment=${assertReleaseLoaderEnvironment.toString()};assertReleaseLoaderEnvironment(env);assertReleaseLoaderEnvironment(process.env);` : ''}
    const libs=process.platform==='linux'?closureLibraryDirectories(${JSON.stringify(target.verifiedRoot ? { verifiedRoot: target.verifiedRoot } : [target.cwd, target.script])}):[];
    const ld=libs.length?[...new Set([...libs,...(env.LD_LIBRARY_PATH||'').split(':'),...(process.env.LD_LIBRARY_PATH||'').split(':')].filter(Boolean))].join(':'):undefined;
    const child=spawn(process.execPath,${JSON.stringify(migrationProcessArguments(target, target.validate, confirmation))},{
      cwd:${JSON.stringify(target.cwd)},env:{...process.env,...env,...(ld?{LD_LIBRARY_PATH:ld}:{})},stdio:['ignore','inherit','inherit']});
    child.once('error',()=>{console.error('Migration process could not start');process.exitCode=1});
    child.once('close',(code,signal)=>{process.exitCode=code??1;if(signal)console.error('Migration process terminated by '+signal)});`;
  const runtime = target.node ? `env -u NODE_OPTIONS -u NODE_PATH ${shellEscape(target.node)}` : 'node';
  return { command: `${runtime} --input-type=module -e ${shellEscape(source)}`, stdin: JSON.stringify(env), confirmation };
}

/** One execution only: a disconnected DB may have committed already. Readiness can retry before this call.
 * Xec's internal timeout returns before process close; the owned abort deadline instead waits for the
 * killed local process/stdio. Explicit empty loader variables override Xec 0.11's inherited environment. */
export async function executeLocalMigration(target: LocalMigrationTarget, env: NodeJS.ProcessEnv,
  options: { signal?: AbortSignal; timeoutMs?: number; validate?: boolean; ledger?: ReleaseMigrationLedger; verifyOnly?: boolean } = {}) {
  const { ledger, verifyOnly = false } = options;
  if ((verifyOnly && !ledger) || (ledger && (options.validate || !target.sealed || target.mode !== 'config' ||
      target.app !== ledger.app || target.service !== ledger.service || target.database !== ledger.database ||
      target.release !== ledger.program)))
    throw Error('A release ledger requires its sealed migration configuration');
  const confirmation = ledger && randomUUID();
  const deadline = AbortSignal.timeout(options.timeoutMs ?? (options.validate ? 600_000 : migrationExecutionTimeout(target.migrationTimeoutMs)));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const closureEnv = target.sealed ? withClosureLibraryPath(env, { verifiedRoot: target.cwd }, process.env) : undefined;
  const engine = new ExecutionEngine({ defaultTimeout: 0, adapters: { local: { killSignal: 'SIGKILL' } } });
  try {
    const result = await engine.execute({ command: process.execPath,
      ...(ledger ? {
        args: [fileURLToPath(new URL('./release-migration-worker.js', import.meta.url)), target.script],
        stdin: JSON.stringify({ ledger, verifyOnly, confirmation }),
      } : { args: [...(target.sealed ? [] : ['--import', 'tsx/esm']), ...migrationProcessArguments(target, options.validate)] }),
      cwd: target.cwd, shell: false, adapter: 'local', timeout: 0, signal, nothrow: true,
      maxBuffer: 16 * 1024 * 1024,
      env: Object.fromEntries(Object.entries({ ...process.env, ...env, ...closureEnv,
        ...(target.sealed ? { NODE_OPTIONS: target.nodeOptions, NODE_PATH: '' } : {})
      }).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    });
    if (signal.aborted) throw Error('Migration was interrupted');
    if (result.exitCode !== 0) {
      const diagnostic = commandFailure(redactDiagnosticText(result.stderr.trim()), 'Migration process failed');
      throw Object.assign(new Error(diagnostic), { exitCode: result.exitCode });
    }
    if (ledger) {
      if (result.stdout.trimEnd().split('\n').at(-1) !== 'verified ' + confirmation)
        throw Error('The release migration did not confirm ledger verification');
      return { stdout: JSON.stringify({ verified: true, applied: !verifyOnly && ledger.pending.length > 0 }), stderr: '' };
    }
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (signal.aborted) throw Error('Migration interrupted or timed out; outcome may be unknown. Inspect the migration ledger before retrying.', { cause: error });
    throw error;
  } finally { await engine.dispose(); }
}
