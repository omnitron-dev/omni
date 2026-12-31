/**
 * Upgrading a node's omnitron from the console.
 *
 * `fleet upgrade` does this from a terminal: build a bundle from the working
 * tree, ship it, install it beside the running copy, switch and restart. The
 * console could not, because the two RPCs that do the last part —
 * `installBundleOnNode`, `activateBundleOnNode` — take an archive path on
 * the DAEMON's filesystem, and only the CLI knew how to produce one.
 *
 * So this is the middle: the daemon builds its own bundle, from the
 * workspace it is running out of, and then calls the same two methods the
 * CLI does. A node ends up with the same artifact whichever surface asked
 * for it.
 *
 * A build takes minutes, so an upgrade is started and polled rather than
 * awaited: `start` returns as soon as the work is under way and `progress`
 * says where it is. That is the same shape as a stack deployment, for the
 * same reason, and the console already knows how to render it.
 *
 * A daemon that is not running from a workspace — one installed from a
 * bundle, which is every node — refuses with the reason rather than failing
 * somewhere inside a build. It has nothing to build FROM.
 */

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { planUpgrade } from './node-upgrade.js';

import type { ILogger } from '@omnitron-dev/titan/module/logger';

import type { UpgradePhase, NodeUpgradeProgress } from '../shared/dto/nodes.js';
export type { UpgradePhase, NodeUpgradeProgress } from '../shared/dto/nodes.js';

/** What this service needs from the node registry. */
export interface UpgradeNodeSource {
  getNode(id: string): { id: string; name: string; isLocal?: boolean } | null;
  /**
   * Every node, in the shape the planner decides on.
   *
   * The planner needs four things `getNode` does not carry: the version each
   * node runs, whether SSH worked last time, and the MACHINE behind the
   * registry row. Asking for them here — rather than reaching into the
   * registry from the planner — keeps this service testable with a literal.
   *
   * Optional so the one existing construction site and the tests keep
   * working; `plan()` refuses with a reason when it is absent, because a
   * planner that answers an empty plan would read as «this fleet is up to
   * date».
   */
  listCandidates?(): readonly import('./node-upgrade.js').UpgradeCandidate[];
}

/** What it needs from the deployer — the same two calls the CLI makes. */
export interface UpgradeDeployer {
  installBundle(target: never, archivePath: string, version: string): Promise<boolean>;
  activateBundle(target: never, version: string, prefix?: string, keepVersions?: number): Promise<boolean>;
  /**
   * `activateBundle` with the node's platform held at its gateways while its
   * apps restart (`maintenance-lock.ts`). Optional, as `underLease` is: the
   * daemon's `RemoteDeployer` has it, and a caller without it activates unheld.
   */
  activateBundleHeld?(target: never, version: string, prefix?: string, keepVersions?: number): Promise<boolean>;
  /**
   * Run `work` holding the node's deploy lease — the same one a stack
   * deployment takes. Optional so a caller without leases keeps working; the
   * daemon's `RemoteDeployer` has it, and the console's upgrades went around
   * it until 2026-09-22: an upgrade could interleave with a deployment on
   * the same machine, one restarting the daemon the other was talking to.
   */
  underLease?<T>(target: never, purpose: string, work: () => Promise<T>): Promise<T>;
}

/**
 * The target version of a plan that did not build one.
 *
 * A sentinel rather than `''`, because `decideFor` compares it against each
 * node's current version and an empty string would silently match a node
 * whose version is unknown — turning «we did not compare» into «already on
 * it», which is the exact reading this plan exists to avoid.
 */
const UNKNOWN_TARGET = '\u0000unbuilt';

/** A bundle built for a rollout: its version, its archive, and how to remove both. */
export interface BuiltBundle {
  readonly version: string;
  readonly archive: string;
  cleanup(): Promise<void>;
}

export class NodeUpgradeService {
  private readonly progressByNode = new Map<string, NodeUpgradeProgress>();
  // The queue object identifies its rollout even if a cancelled node is immediately requeued.
  private readonly inFlight = new Map<string, readonly string[]>();
  /** Nodes accepted by a rollout and still waiting for a slot, in order. */
  private readonly queue: string[] = [];
  /** Nodes whose install or activate is running now — not interruptible. */
  private readonly running = new Set<string>();

  constructor(
    private readonly logger: ILogger,
    private readonly nodes: UpgradeNodeSource,
    /** Resolves a node id to the deploy target, credentials included. */
    private readonly toTarget: (nodeId: string) => Promise<never>,
    private readonly deployer: () => UpgradeDeployer,
    private readonly audit?: { record(entry: { action: string; resourceType: string; resourceId?: string; details?: Record<string, unknown> }): Promise<void> } | undefined,
    /**
     * How a bundle is built. The default runs `bundle-build-worker.ts` in a
     * child process; a court passes its own so the queue can be judged
     * without compiling omnitron.
     */
    private readonly buildBundle?: (workspace: string, label: string) => Promise<BuiltBundle>,
  ) {}

  /** Everything this daemon has been asked to upgrade, newest state per node. */
  listProgress(): NodeUpgradeProgress[] {
    return [...this.progressByNode.values()].sort((a, b) => b.at.localeCompare(a.at));
  }

  progressFor(nodeId: string): NodeUpgradeProgress | null {
    return this.progressByNode.get(nodeId) ?? null;
  }

  /**
   * What a rollout would do to each node, without doing any of it.
   *
   * Any installed controller can report inventory and transport eligibility.
   * An explicit version comparison builds and releases a temporary source bundle.
   */
  async plan(
    only?: readonly string[],
    options: { readonly build?: boolean } = {},
  ): Promise<import('./node-upgrade.js').UpgradePlan & { readonly compared: boolean }> {
    // Said as a refusal, not as an empty plan. A planner wired without a
    // candidate source that answered `rows: []` would be read as «nothing
    // to upgrade», which is the one thing it cannot know.
    if (!this.nodes.listCandidates) {
      return {
        targetVersion: '',
        steps: [],
        toUpgrade: [],
        refusal: 'This daemon cannot list its fleet, so it cannot plan a rollout',
        compared: false,
      };
    }

    const candidates = this.nodes.listCandidates();

    // WITHOUT A BUILD by default, and this is the important default.
    //
    // Naming the target version means compiling the workspace, and
    // `bundle-builder` does that with 42 synchronous fs calls including a
    // recursive `cpSync` of whole packages. On the daemon's own thread that
    // is not slow, it is a STOP: measured from the console, the master
    // answered nothing at all for ~150 s — health checks, node polls and
    // every other RPC stood still with it — and the request hit the gateway's
    // then-current timeout. A larger deadline cannot keep this loop responsive.
    //
    // The cheap plan still answers most of the question: which nodes are
    // local, which refused SSH, which would be attempted. What it cannot say
    // is «already on it», and it says THAT rather than pretending the
    // comparison happened.
    if (!options.build) {
      const plan = planUpgrade(candidates, UNKNOWN_TARGET, only ? { only } : {});
      return { ...plan, targetVersion: UNKNOWN_TARGET, compared: false };
    }

    const workspace = this.workspaceRoot();
    if (!workspace) {
      return {
        targetVersion: '',
        steps: [],
        toUpgrade: [],
        refusal: 'This daemon does not run from an omnitron workspace, so it has no source to build a bundle from',
        compared: false,
      };
    }

    // Built in a child process, like a rollout's bundle: the in-process
    // build this used to run is what stopped the daemon for ~150 s.
    const bundle = await (this.buildBundle ?? ((w, l) => this.buildInChild(w, l)))(workspace, `plan-${Date.now()}`);

    try {
      return { ...planUpgrade(candidates, bundle.version, only ? { only } : {}), compared: true };
    } finally {
      // A plan ships nothing, so the bundle it built has no further use.
      // Left behind, one per press of the Plan button, it is tens of
      // megabytes of staging directory each time.
      await bundle.cleanup().catch(() => undefined);
    }
  }

  /**
   * Begin an upgrade of one node — a rollout of one.
   *
   * Kept for the per-node button and the RPC that has always been there; it
   * goes through the same queue as a fleet rollout, so there is one path for
   * «build, lease, install, activate», not two that drift.
   */
  async start(nodeId: string): Promise<{ started: boolean; reason?: string }> {
    const outcome = this.rollout([nodeId], 1);
    if (outcome.accepted.length === 1) return { started: true };
    return { started: false, reason: outcome.refused[0]?.because ?? 'Not accepted' };
  }

  /**
   * Queue a rollout and return at once: what was taken, what was not and why.
   *
   * ONE bundle for the whole rollout, built in a child process
   * (`bundle-build-worker.ts`) so the daemon keeps answering while it
   * compiles; every accepted node then receives that same version. Building
   * per node, as the first version of this did, made «upgrade the fleet»
   * mean N builds of possibly different trees. Two rollouts at once each
   * install their own bundle on their own nodes — they share the queue's
   * numbering, not its nodes.
   *
   * `concurrency` nodes at a time, default 1: an upgrade restarts the daemon
   * it lands on, and a fleet that restarts together has no witness left.
   * The rest wait in `queued` with a position that is updated as the queue
   * moves.
   *
   * The decision of what to touch is `planUpgrade`, the same pure function
   * the plan shows — so the rollout refuses exactly what the plan said it
   * would, in the same words: the local daemon, a node SSH did not reach,
   * the second registry name for one machine.
   */
  rollout(
    nodeIds: readonly string[],
    concurrency = 1,
  ): { accepted: string[]; refused: Array<{ nodeId: string; because: string }> } {
    const refused: Array<{ nodeId: string; because: string }> = [];
    const accepted: string[] = [];

    const workspace = this.workspaceRoot();
    if (!workspace) {
      const because = 'This daemon does not run from an omnitron workspace, so it has no source to build a bundle from';
      for (const id of nodeIds) {
        this.emit(id, 'refused', 0, because, null);
        refused.push({ nodeId: id, because });
      }
      return { accepted, refused };
    }

    // Without a candidate list every node would read «No such node» — a
    // wrong sentence about nodes that exist. Refused in the plan's words.
    if (!this.nodes.listCandidates) {
      const because = 'This daemon cannot list its fleet, so it cannot plan a rollout';
      for (const id of nodeIds) refused.push({ nodeId: id, because });
      return { accepted, refused };
    }

    // The same decision the plan shows, without a build: which to touch.
    const candidates = this.nodes.listCandidates();
    const plan = planUpgrade(candidates, UNKNOWN_TARGET, { only: nodeIds });
    if (plan.refusal) {
      for (const id of nodeIds) refused.push({ nodeId: id, because: plan.refusal });
      return { accepted, refused };
    }
    const decided = new Map(plan.steps.map((st) => [st.node.nodeId, st]));

    for (const id of new Set(nodeIds)) {
      const node = this.nodes.getNode(id);
      if (!node) {
        refused.push({ nodeId: id, because: 'No such node' });
        continue;
      }
      if (this.inFlight.has(id)) {
        refused.push({ nodeId: id, because: 'An upgrade of this node is already queued or running' });
        continue;
      }
      // Planned against the unbuilt target, every node the plan would touch
      // reads `upgrade` — nothing has been compared, because the bundle is
      // built below. What the plan skips or refuses stays refused, in its
      // own words.
      const decision = decided.get(id)?.decision;
      if (decision?.action !== 'upgrade') {
        refused.push({
          nodeId: id,
          because: decision?.because ?? (node.isLocal ? 'This is the local daemon — it is upgraded by rebuilding it' : 'The plan did not select this node'),
        });
        continue;
      }
      accepted.push(id);
    }

    if (accepted.length === 0) return { accepted, refused };

    const pending = [...accepted];
    for (const id of pending) {
      this.inFlight.set(id, pending);
      this.queue.push(id);
    }
    this.renumberQueue();

    const width = Math.max(1, Math.min(8, Math.floor(concurrency) || 1));
    void this.runRollout(pending, width, workspace).catch((err: unknown) => {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 240);
      // Every node still waiting is told why it will not run — a rollout
      // that failed to build leaves no node silently «queued» for ever.
      for (const id of pending) {
        if (this.inFlight.get(id) !== pending) continue;
        this.dequeue(id);
        this.emit(id, 'failed', 0, `The rollout could not build its bundle: ${message}`, null);
        this.inFlight.delete(id);
      }
      this.renumberQueue();
      this.logger.error({ error: message }, 'Fleet rollout failed');
    });
    return { accepted, refused };
  }

  /**
   * Take a node out of a rollout — only if it has not started.
   *
   * A node already installing is not interrupted: stopping between unpacking
   * and activating leaves it worse than either end, and the answer says so.
   */
  cancel(nodeId: string): { stopped: boolean; because: string } {
    if (this.running.has(nodeId)) {
      return {
        stopped: false,
        because: 'This node is installing now — an upgrade is not interrupted between unpacking and activating',
      };
    }
    if (!this.queue.includes(nodeId)) {
      return { stopped: false, because: 'This node is not waiting in a rollout' };
    }
    this.dequeue(nodeId);
    this.inFlight.delete(nodeId);
    this.emit(nodeId, 'refused', 0, 'Dropped from the rollout before it started', null);
    this.renumberQueue();
    return { stopped: true, because: 'Dropped from the rollout before it started' };
  }

  private async runRollout(mine: string[], width: number, workspace: string): Promise<void> {
    const label = `${process.pid}-rollout-${Date.now()}`;
    for (const id of mine) {
      if (this.inFlight.get(id) === mine) this.emitQueued(id, 'Building one bundle for the whole rollout…');
    }
    const bundle = await (this.buildBundle ?? ((w, l) => this.buildInChild(w, l)))(workspace, label);
    this.logger.info({ version: bundle.version, nodes: mine.length, concurrency: width }, 'Fleet rollout: bundle built');

    // Empty just this rollout's pending list before awaiting any lease cleanup.
    // Other workers finish their current node and share the same stop decision.
    const stopAfter = (failed: string) => {
      if (mine.length === 0) return;
      const notAttempted: string[] = [];
      for (const id of mine.splice(0)) {
        if (this.inFlight.get(id) !== mine) continue;
        this.dequeue(id);
        this.inFlight.delete(id);
        notAttempted.push(id);
        this.emit(id, 'refused', 0, `Rollout stopped after the upgrade of ${failed} failed. This node was not changed.`, null);
      }
      this.renumberQueue();
      if (notAttempted.length) void this.audit?.record({
        action: 'node.rollout.stopped', resourceType: 'node', resourceId: failed,
        details: { version: bundle.version, notAttempted },
      });
    };
    try {
      const workers = Array.from({ length: width }, async () => {
        for (;;) {
          const next = this.takeNext(mine);
          if (!next) return;
          await this.upgradeOne(next, bundle.version, bundle.archive, stopAfter);
        }
      });
      await Promise.all(workers);
    } finally {
      await bundle.cleanup();
    }
  }

  /** The next node of one rollout still waiting; one dropped by `cancel` has left the queue and is skipped. */
  private takeNext(mine: string[]): string | undefined {
    for (let id = mine.shift(); id !== undefined; id = mine.shift()) {
      if (this.inFlight.get(id) !== mine) continue;
      this.dequeue(id);
      this.renumberQueue();
      return id;
    }
    return undefined;
  }

  private async upgradeOne(nodeId: string, version: string, archive: string, stopAfter: (id: string) => void): Promise<void> {
    let nodeName = nodeId;
    this.running.add(nodeId);
    try {
      nodeName = this.nodes.getNode(nodeId)?.name ?? nodeId;
      const target = await this.toTarget(nodeId);
      const deployer = this.deployer();
      let installed = false;
      const work = async (): Promise<boolean> => {
        let activated = false;
        try {
          this.emit(nodeId, 'transferring', 40, `Installing ${version}`, version);
          installed = await deployer.installBundle(target, archive, version) === true;
          if (!installed) return false;
          this.emit(nodeId, 'activating', 80, 'Switching the node into the new version', version);
          // Held where the deployer can: activation stops every app on the node.
          activated = (deployer.activateBundleHeld
            ? await deployer.activateBundleHeld(target, version, '/opt/omnitron', 3)
            : await deployer.activateBundle(target, version, '/opt/omnitron', 3)) === true;
          return activated;
        } finally {
          if (!activated) stopAfter(nodeId);
        }
      };
      const confirmed = deployer.underLease ? await deployer.underLease(target, `upgrade to ${version}`, work) : await work();
      if (confirmed !== true) {
        stopAfter(nodeId);
        this.emit(nodeId, 'failed', installed ? 80 : 40,
          installed ? 'Activation not confirmed; inspect the host before continuing' : 'The install failed; activation was not attempted',
          version);
        return;
      }
      this.emit(nodeId, 'done', 100, `Running ${version}`, version);
      this.logger.info({ node: nodeName, nodeId, version }, 'Node upgraded');
    } catch (err) {
      stopAfter(nodeId);
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      this.emit(nodeId, 'failed', 0, message, version);
      this.logger.error({ node: nodeName, nodeId, error: message }, 'Node upgrade failed');
    } finally {
      this.running.delete(nodeId);
      this.inFlight.delete(nodeId);
    }
  }

  /**
   * Build the bundle in a child process and wait for its one line of JSON.
   *
   * The child is this module's sibling, run with the daemon's own node and
   * loader flags, so it builds exactly what an in-process build would have.
   * Fifteen minutes is past any build measured; a build that takes longer is
   * a build that hung.
   */
  private async buildInChild(workspace: string, label: string): Promise<BuiltBundle> {
    const { releaseCommand, ReleaseCommandError } = await import('@xec-sh/ops/release');
    const { allocateBundleWorkspace } = await import('./bundle-builder.js');
    const { failureReason, readBundleResult, UNCONFIRMED_BUILD } = await import('./bundle-worker-protocol.js');
    const { uncertainBuildStep } = await import('../release/build-step.js');
    const worker = fileURLToPath(new URL('./bundle-build-worker.js', import.meta.url));
    const session = allocateBundleWorkspace(label);
    const signal = AbortSignal.timeout(15 * 60_000);
    try {
      const stdout = await releaseCommand(workspace, process.execPath,
        [...process.execArgv, worker, workspace, session.directory],
        { signal, timeoutMs: 0, outputLimit: 256 * 1024 });
      if (!session.verify()) throw Error('Bundle workspace is missing');
      const version = readBundleResult(stdout, session.archive);
      return { version, archive: session.archive, cleanup: session.cleanup };
    } catch (error) {
      if (uncertainBuildStep(error) || signal.aborted ||
        (error instanceof ReleaseCommandError && error.status === UNCONFIRMED_BUILD)) {
        throw Error(`Build termination unconfirmed. Preserving ${session.directory}`, { cause: error });
      }
      await session.cleanup();
      if (!(error instanceof ReleaseCommandError)) throw error;
      const reason = failureReason(error.stderr) ?? error.stderr.trim().split('\n').slice(-4).join(' | ');
      throw new Error(`the bundle build failed: ${reason || error.message}`, { cause: error });
    }
  }

  private dequeue(nodeId: string): void {
    const i = this.queue.indexOf(nodeId);
    if (i >= 0) this.queue.splice(i, 1);
  }

  /** Every waiting node told its current place — a position that went stale would say something false. */
  private renumberQueue(): void {
    this.queue.forEach((id) => this.emitQueued(id));
  }

  private emitQueued(nodeId: string, message?: string): void {
    const position = this.queue.indexOf(nodeId) + 1;
    const entry: NodeUpgradeProgress = {
      nodeId,
      phase: 'queued',
      percent: 0,
      message: message ?? (position === 1 ? 'Next in the rollout' : `Waiting — ${position - 1} ahead`),
      version: null,
      at: new Date().toISOString(),
      ...(position > 0 ? { position } : {}),
    };
    this.progressByNode.set(nodeId, entry);
  }

  /**
   * The workspace this daemon runs out of, or null when it does not.
   *
   * From this module's own location rather than `process.cwd()`: a daemon
   * started by launchd or systemd has a working directory that says nothing
   * about where its code is.
   */
  private workspaceRoot(): string | null {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      // Synchronous on purpose: this decides whether to start at all.
      let dir = here;
      for (;;) {
        if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    } catch {
      return null;
    }
  }

  private emit(
    nodeId: string,
    phase: UpgradePhase,
    percent: number,
    message: string,
    version: string | null,
  ): void {
    const entry: NodeUpgradeProgress = {
      nodeId,
      phase,
      percent,
      message,
      version,
      at: new Date().toISOString(),
    };
    this.progressByNode.set(nodeId, entry);

    if (phase === 'done' || phase === 'failed') {
      void this.audit?.record({
        action: phase === 'done' ? 'node.upgrade' : 'node.upgrade.failed',
        resourceType: 'node',
        resourceId: nodeId,
        details: { version: version ?? 'unknown', message },
      });
    }
  }
}
