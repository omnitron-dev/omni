/**
 * A master could tell a node what to do and could not ask what it had done.
 *
 * A master reaches its nodes with a `service_role` token minted from the
 * node's own signing secret — no session, no human. `shared/roles.ts` has
 * carried the warning since the first time this happened:
 *
 *   «anything else the control plane asks a node to do needs it too, and
 *    spelling it out three times is how one of them ends up without it»
 *
 * and then, on the reading half:
 *
 *   «a master could TELL a node to provision its infrastructure and could
 *    not ASK what it had provisioned»
 *
 * It happened a third time, on three methods at once, and every one of them
 * is a READ the control plane makes about a node it drives:
 *
 *     OmnitronSync.getSyncStatus        VIEWER_ROLES
 *     OmnitronTelemetry.getRelayStats   VIEWER_ROLES
 *     OmnitronCluster.getClusterState   VIEWER_ROLES
 *
 * `VIEWER_ROLES` is the human hierarchy — admin, operator, viewer — and
 * `service_role` is not in it. So the node authenticated the master's
 * credential, accepted `drainBuffer` and `ackDrained` from it (both spell
 * `service_role` out by hand), and answered `Missing required role` to the
 * read beside them.
 *
 * Measured on the live stand, 2026-09-22, after the «Sync» column was wired
 * to real data: the column stayed EMPTY beside a connected node with tens of
 * thousands of entries replicating through it — 10 000 pulled per sweep, the
 * safety limit. The refusal was caught and logged at `debug`, and the
 * daemon logs at `info`, so the effect was a blank cell and no line anywhere
 * saying why.
 *
 * What the other two cannot answer is worse than a blank column. Their own
 * docblocks say it: `totalDropped` is «the one counter in the fleet that
 * reports LOSS», and two nodes naming different leaders is «the state in
 * which every node is individually healthy and the fleet is not».
 *
 * So this court is a REGISTRY, not three assertions. Every call the master
 * makes to a node is listed here and checked against the decorator that
 * guards it, and a second test fails if the code grows a call this list does
 * not name — because the list going stale is the way this defect comes back
 * a fourth time.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const SRC = new URL('../../src/', import.meta.url).pathname;

/** Every service+method the master invokes on a node, and where from. */
const CONTROL_PLANE_CALLS: ReadonlyArray<{ service: string; method: string; why: string }> = [
  { service: 'OmnitronInfra', method: 'provisionStack', why: 'stack start on a remote node' },
  { service: 'OmnitronInfra', method: 'getConnectionInfo', why: 'what the node provisioned' },
  { service: 'OmnitronInfra', method: 'getState', why: 'infrastructure status for the console' },
  { service: 'OmnitronInfra', method: 'listContainers', why: 'container list for the console' },
  { service: 'OmnitronInfra', method: 'inspectHostServices', why: '`infra inspect` — the host read, without a deployment' },
  { service: 'OmnitronInfra', method: 'observeHostStartup', why: 'observe queued systemd jobs without repeating their start' },
  { service: 'OmnitronDaemon', method: 'ping', why: 'the daemon\'s own node check, over the mesh, before a direct dial' },
  { service: 'OmnitronDaemon', method: 'status', why: 'what the node is running' },
  { service: 'OmnitronDaemon', method: 'getHealth', why: 'node health for the console' },
  { service: 'OmnitronDaemon', method: 'getMetrics', why: 'node metrics for the console' },
  { service: 'OmnitronDaemon', method: 'inspectInstalledArtifacts', why: 'compare the installed release with its recorded provenance' },
  { service: 'OmnitronDaemon', method: 'attestApplicationOwner', why: 'verify the supervised owner when checking an application release' },
  { service: 'OmnitronSystemInfo', method: 'getSnapshot', why: 'read the selected host through the authenticated mesh' },
  { service: 'OmnitronSync', method: 'drainBuffer', why: 'pull replicated entries' },
  { service: 'OmnitronSync', method: 'ackDrained', why: 'release what the master stored' },
  { service: 'OmnitronSync', method: 'issueAlertDrill', why: 'queue the diagnostic incident on the enrolled source' },
  { service: 'OmnitronSync', method: 'inspectAlertDrill', why: 'verify both retained source acknowledgements' },
  { service: 'OmnitronSync', method: 'getSyncStatus', why: 'the «Sync» column, and the backlog' },
  { service: 'OmnitronSync', method: 'readUnverifiedMetrics', why: 'read the bounded source window for reconciliation' },
  { service: 'OmnitronSync', method: 'acknowledgeReconciliation', why: 'submit proofs after checking database records' },
  { service: 'OmnitronProject', method: 'inspectNodeStackStop', why: 'inspect the exact remote allocation' },
  { service: 'OmnitronProject', method: 'prepareNodeStackStop', why: 'reserve the allocation under the current execution fence' },
  { service: 'OmnitronProject', method: 'executeNodeStackStop', why: 'stop the approved remote allocation' },
  { service: 'OmnitronProject', method: 'prepareNodeInstalledResume', why: 'inspect the installed closure after a signed stop' },
  { service: 'OmnitronProject', method: 'executeNodeInstalledResume', why: 'resume the signed application allocation' },
  { service: 'OmnitronProject', method: 'getNodeInstalledResumeReceipt', why: 'resolve a lost reply without repeating a launch' },
  { service: 'OmnitronTelemetry', method: 'getRelayStats', why: 'the only counter that reports LOSS' },
  { service: 'OmnitronCluster', method: 'getClusterState', why: 'split brain is only visible across nodes' },
  { service: 'OmnitronFileNode', method: 'invoke', why: 'bounded filesystem operations authenticated by the mesh' },
];

function optionsOf(node: ts.ClassDeclaration | ts.MethodDeclaration, key: string) {
  const decorators = ts.getDecorators(node)?.map(item => item.expression).filter(
    (call): call is ts.CallExpression => ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === key,
  );
  return decorators?.length === 1 ? decorators[0]!.arguments[0] : undefined;
}

function property(options: ts.Expression | undefined, key: string) {
  if (!options || !ts.isObjectLiteralExpression(options)) return undefined;
  if (options.properties.some(p => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return undefined;
  const fields = options.properties.filter(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
  return fields.length === 1 && ts.isPropertyAssignment(fields[0]!) ? fields[0]!.initializer : undefined;
}

function register(found: Map<string, ts.ClassDeclaration>, file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const cls of source.statements.filter(ts.isClassDeclaration)) {
    const id = property(optionsOf(cls, 'Service'), 'name');
    if (!id) continue;
    const name = ts.isStringLiteral(id) ? id.text :
      ts.isIdentifier(id) && id.text === 'DAEMON_SERVICE_ID' ? 'OmnitronDaemon' : undefined;
    if (!name) continue;
    if (found.has(name)) throw Error('Ambiguous RPC service ' + name);
    found.set(name, cls);
  }
}

function rpcServices() {
  const found = new Map<string, ts.ClassDeclaration>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.rpc-service.ts')) {
        register(found, full, readFileSync(full, 'utf8'));
      }
    }
  };
  walk(SRC);
  return found;
}

/** Only the concrete method owns the decorator at runtime. */
function guardOf(cls: ts.ClassDeclaration, method: string) {
  const methods = cls.members.filter(ts.isMethodDeclaration).filter(member =>
    member.body && ts.isIdentifier(member.name) && member.name.text === method);
  return methods.length === 1 ? property(optionsOf(methods[0]!, 'Public'), 'auth') : undefined;
}

function admitsMaster(auth: ts.Expression | undefined, publicPing = false) {
  if (property(auth, 'allowAnonymous')?.kind === ts.SyntaxKind.TrueKeyword) return publicPing;
  const roles = property(auth, 'roles');
  if (!roles) return false;
  if (ts.isIdentifier(roles)) return ['CONTROL_PLANE_ROLES', 'CONTROL_PLANE_READ_ROLES'].includes(roles.text);
  return ts.isArrayLiteralExpression(roles) && roles.elements.some(role => ts.isStringLiteral(role) && role.text === 'service_role');
}

describe('a master could tell a node and not ask it', () => {
  function snapshotGuard(methods: string) {
    const services = new Map<string, ts.ClassDeclaration>();
    register(services, 'fixture.rpc-service.ts', `
      @Service({name: 'Other'}) class Other {
        @Public({auth: {roles: CONTROL_PLANE_ROLES}}) getSnapshot() {}
      }
      @Service({name: 'Reader'}) class Reader {
        getSnapshot(): string;
        getSnapshot(key: string): string;
        ${methods}
        @Public({auth: {roles: CONTROL_PLANE_ROLES}}) next() {}
      }
    `);
    return guardOf(services.get('Reader')!, 'getSnapshot');
  }

  it('checks the implementation behind overloads', () => {
    const auth = snapshotGuard(`
      @Public({auth: {roles: CONTROL_PLANE_READ_ROLES}})
      async getSnapshot(key?: string) { return key ?? ''; }
    `);
    expect(admitsMaster(auth)).toBe(true);
  });

  it.each([
    '',
    '/* @Public({auth: {roles: CONTROL_PLANE_ROLES}}) */ getSnapshot() {}',
    '@Public({auth: {roles: CONTROL_PLANE_ROLES}}) getSnapshot(x: number): string; getSnapshot() {}',
    '@Public({auth: {roles: VIEWER_ROLES}, description: "service_role"}) getSnapshot() {}',
    '@Public({auth: {roles: CONTROL_PLANE_ROLES}, ...other}) getSnapshot() {}',
    '@Public({auth: {allowAnonymous: true}}) getSnapshot() {}',
  ])('rejects a missing or unrelated implementation guard (%s)', (methods) => {
    expect(admitsMaster(snapshotGuard(methods))).toBe(false);
  });

  it('every call the master makes to a node admits service_role', () => {
    const services = rpcServices();
    const refused: string[] = [];

    for (const { service, method, why } of CONTROL_PLANE_CALLS) {
      const source = services.get(service);
      expect(source, `${service} is not an rpc service in this tree`).toBeTruthy();
      const guard = guardOf(source!, method);
      expect(guard, `${service}.${method} has no @Public decorator`).toBeTruthy();

      if (!admitsMaster(guard, service === 'OmnitronDaemon' && method === 'ping')) {
        refused.push(`${service}.${method} (${why}) — ${guard!.getText().slice(0, 80)}`);
      }
    }

    expect(refused, 'a node refusing its own master').toEqual([]);
  });

  it('the registry above names every call the code actually makes', () => {
    // The list going stale is how this comes back. A call added to the code
    // and not to the list would be unchecked, and would look checked.
    const listed = new Set(CONTROL_PLANE_CALLS.map((c) => `${c.service}.${c.method}`));
    const seen = new Set<string>();

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) {
          const source = readFileSync(full, 'utf8');
          // The connector also binds host, port and authenticated peer before
          // dispatching a literal service/method pair through its local call().
          if (entry.name === 'slave-connector.ts') {
            for (const m of source.matchAll(/\bcall\(\s*'(Omnitron[A-Za-z]+)',\s*'([a-zA-Z]+)'/g)) {
              seen.add(`${m[1]}.${m[2]}`);
            }
          }
          for (const m of source.matchAll(
            /(?:invokeOnSlave|askNode)(?:<[^>]*>)?\([^)]*?'(Omnitron[A-Za-z]+)',\s*\n?\s*'([a-zA-Z]+)'/g,
          )) {
            seen.add(`${m[1]}.${m[2]}`);
          }
        }
      }
    };
    walk(SRC);

    expect(seen.size, 'the scan found no calls at all — it has stopped working').toBeGreaterThan(3);
    expect(seen).toContain('OmnitronSync.issueAlertDrill');
    expect(seen).toContain('OmnitronSync.inspectAlertDrill');
    expect([...seen].filter((c) => !listed.has(c)), 'calls nobody checks').toEqual([]);
  });

  it('names the calls whose method it cannot read, so they are not assumed covered', () => {
    // The scan above matches a LITERAL method name. `daemonAnswer` passes one
    // through a variable —
    //
    //     this.askNode<T>(nodeId, 'OmnitronDaemon', method, args, null)
    //
    // — so its three methods (`status`, `getHealth`, `getMetrics`, fixed by
    // the parameter's union type) were invisible to it, and the test above
    // said «the registry names every call the code makes» while seeing none
    // of them. A scanner that cannot see part of its subject must SAY so,
    // not pass quietly; that is the difference between a check and a
    // decoration.
    //
    // So: every service reached through a variable method must have at least
    // one entry in the registry, and this assertion prints which services
    // those are, because their method lists are maintained by hand.
    const byVariable = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) {
          for (const m of readFileSync(full, 'utf8').matchAll(
            /(?:invokeOnSlave|askNode)(?:<[^>]*>)?\([^)]*?'(Omnitron[A-Za-z]+)',\s*\n?\s*([a-z][\w.]*)\s*[,)]/g,
          )) {
            byVariable.add(m[1] as string);
          }
        }
      }
    };
    walk(SRC);

    const covered = new Set(CONTROL_PLANE_CALLS.map((c) => c.service));
    expect(
      [...byVariable].filter((svc) => !covered.has(svc)),
      'a service reached with a computed method and no entry in the registry',
    ).toEqual([]);
  });
});
