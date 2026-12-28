/**
 * omnitron secret set|get|list|delete — Encrypted secrets management
 *
 * Two operation modes:
 * 1. Daemon running: uses RPC to OmnitronSecrets service
 * 2. Daemon offline: direct file access via SecretsService
 *
 * Secrets are encrypted with AES-256-GCM in the daemon SQLite state store.
 */

import { log, prism } from '@xec-sh/kit';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { readSecretFromStdin } from './secret-input.js';
import type { IOmnitronSecretsService } from '../shared/dto/services.js';

/**
 * Decide whether to fall back to direct file access, and say so when the
 * fallback is hiding something.
 *
 * The four commands below each carried `catch { /* Fall through *\/ }`. A
 * daemon that is not running is the case the fallback exists for, and
 * silence there is right. A daemon that IS running and whose RPC failed is a
 * different event entirely, and it was reported as success: `omnitron secret
 * list` printed the keys it read from disk while the daemon could not
 * decrypt the same file — the two sides had different default passphrases,
 * and the CLI's silent fallback is why that could persist unnoticed while
 * the console and the MCP tools failed.
 *
 * Returns true when the caller should read the file directly.
 */
function warnIfHidingAFailure(err: unknown, reachable: boolean): void {
  if (!reachable) return;
  log.warn(
    `Daemon is running but its secrets RPC failed: ${(err as Error)?.message ?? String(err)}`
  );
  log.warn('Falling back to direct file access — these two can disagree; the daemon\'s answer is what the console and MCP tools see.');
}

/**
 * A write refused by a running daemon ends there.
 *
 * The daemon holds the decrypted vault in memory (`SecretsService.load`
 * answers from its cache) and `save` writes the whole map. A key the CLI wrote
 * to the store behind it was invisible to the daemon, and the daemon's next
 * write of any key put back the map it had — the CLI's write gone, after it
 * had printed «set (direct mode)». Reads may still fall back; a write may not.
 */
function refuseAWriteBehindTheDaemon(what: string, err: unknown): void {
  log.error(
    `Could not ${what}: the daemon is running and refused it — ${(err as Error)?.message ?? String(err)}. ` +
      'Nothing was written: the daemon holds the vault in memory, and a write to the file behind it would be undone by its next one.',
  );
  process.exitCode = 1;
}

export async function secretSetCommand(
  key: string,
  value?: string,
  options: { stdin?: boolean } = {},
): Promise<void> {
  if (options.stdin && value !== undefined) {
    throw new Error('Choose either stdin or a positional value, not both');
  }
  if (value === undefined) {
    value = await readSecretFromStdin('value', 'Vault');
  } else {
    log.warn('A positional secret can appear in shell history and process arguments. Omit the value to use hidden terminal input or stdin.');
  }
  // Try daemon RPC first, fall back to direct file access
  const client = createDaemonClient();

  let reachable = false;
  try {
    reachable = await client.isReachable();
    if (reachable) {
      await (await secretsRpc(client)).set({ key, value });
      log.success(`Secret '${key}' set`);
      await client.disconnect();
      return;
    }
  } catch (err) {
    if (reachable) {
      refuseAWriteBehindTheDaemon(`set '${key}'`, err);
      await client.disconnect();
      return;
    }
  }
  await client.disconnect();

  // Direct file access (daemon offline)
  const secrets = await createDirectService();
  await secrets.set(key, value);
  log.success(`Secret '${key}' set (direct mode)`);
}

export async function secretGetCommand(key: string): Promise<void> {
  const client = createDaemonClient();

  let reachable = false;
  try {
    reachable = await client.isReachable();
    if (reachable) {
      const result = await (await secretsRpc(client)).get({ key });
      if (result.value !== null) {
        // Output raw value to stdout for scripting compatibility
        process.stdout.write(result.value + '\n');
      } else {
        log.warn(`Secret '${key}' not found`);
      }
      await client.disconnect();
      return;
    }
  } catch (err) {
    warnIfHidingAFailure(err, reachable);
  }
  await client.disconnect();

  // Direct file access
  const secrets = await createDirectService();
  const value = await secrets.get(key);
  if (value !== null) {
    process.stdout.write(value + '\n');
  } else {
    log.warn(`Secret '${key}' not found`);
  }
}

export async function secretSyncProbeNetrcCommand(name: string, key: string): Promise<void> {
  const { OMNITRON_HOME, instanceLifecycleSocket } = await import('../config/defaults.js');
  const { syncProbeNetrc } = await import('./probe-netrc.js');
  const client = createDaemonClient(instanceLifecycleSocket());
  try {
    const directory = await syncProbeNetrc(OMNITRON_HOME, name, async () => {
      try {
        const rpc = await secretsRpc(client);
        return (await rpc.get({ key })).value;
      } catch {
        throw Error('Cannot read the active controller vault for the health probe');
      }
    });
    log.success('Synchronized health.netrc for the read-only directory mount ' + directory);
  } finally {
    await client.disconnect();
  }
}

export async function secretListCommand(): Promise<void> {
  const client = createDaemonClient();

  let reachable = false;
  try {
    reachable = await client.isReachable();
    if (reachable) {
      const result = await (await secretsRpc(client)).list();
      printKeys(result.keys);
      await client.disconnect();
      return;
    }
  } catch (err) {
    warnIfHidingAFailure(err, reachable);
  }
  await client.disconnect();

  // Direct file access
  const secrets = await createDirectService();
  const keys = await secrets.list();
  printKeys(keys);
}

export async function secretDeleteCommand(key: string): Promise<void> {
  const client = createDaemonClient();

  let reachable = false;
  try {
    reachable = await client.isReachable();
    if (reachable) {
      const result = await (await secretsRpc(client)).delete({ key });
      if (result.existed) {
        log.success(`Secret '${key}' deleted`);
      } else {
        log.warn(`Secret '${key}' not found`);
      }
      await client.disconnect();
      return;
    }
  } catch (err) {
    if (reachable) {
      refuseAWriteBehindTheDaemon(`delete '${key}'`, err);
      await client.disconnect();
      return;
    }
  }
  await client.disconnect();

  // Direct file access (daemon offline)
  const secrets = await createDirectService();
  const existed = await secrets.delete(key);
  if (existed) {
    log.success(`Secret '${key}' deleted (direct mode)`);
  } else {
    log.warn(`Secret '${key}' not found`);
  }
}

// =============================================================================
// Helpers
// =============================================================================

function printKeys(keys: string[]): void {
  if (keys.length === 0) {
    log.info('No secrets stored');
    return;
  }
  log.info(`${prism.bold('Secrets')} (${keys.length}):`);
  for (const key of keys.sort()) {
    log.info(`  ${key}`);
  }
}

/**
 * The daemon's secrets service.
 *
 * Through `client.service()`, the way every other command reaches a service.
 * This used to reach into the client's privates — `client['netron']`,
 * `getPeers()` — walk the peers itself and swallow every error with
 * `continue`, so a lookup that failed for any reason at all ended as
 *
 *     Daemon is running but its secrets RPC failed: OmnitronSecrets service not found
 *
 * on a daemon that exposes `OmnitronSecrets` unconditionally at startup.
 * Every write then went through the file fallback, which the warning beside
 * it says can disagree with what the console and the MCP tools see — and six
 * writes made that way in one sequence landed as none.
 */
/**
 * `omnitron secret rotate-rpcauth <passwordKey> --user-key <key> --auth-key <key>`
 *
 * A new RPC password, and the `rpcauth` value bitcoind keeps in its place,
 * written as a pair — the one writer of both, so the two cannot disagree.
 *
 * The password is born in this process and goes to the vault and nowhere
 * else: not on a command line (`secret set` takes its value as an argument,
 * which puts it in the shell history and the process table), not on the
 * terminal. What is printed is the key names and the user.
 */
export async function secretRotateRpcauthCommand(
  passwordKey: string,
  opts: { userKey: string; authKey: string },
): Promise<void> {
  const { randomBytes } = await import('node:crypto');
  const { rpcauth, rpcauthAccepts } = await import('../shared/rpcauth.js');

  const client = createDaemonClient();
  let reachable = false;
  try {
    reachable = await client.isReachable();
    const vault = reachable
      ? await (async () => {
          const rpc = await secretsRpc(client);
          return {
            get: async (key: string) => (await rpc.get({ key })).value,
            set: async (key: string, value: string) => void (await rpc.set({ key, value })),
          };
        })()
      : await (async () => {
          const direct = await createDirectService();
          return { get: (key: string) => direct.get(key), set: (key: string, value: string) => direct.set(key, value) };
        })();

    const user = await vault.get(opts.userKey);
    if (!user) {
      log.error(`'${opts.userKey}' is not in the vault — the rpcauth value names a user, and there is none to name.`);
      process.exitCode = 1;
      return;
    }

    // 32 random bytes, URL-safe: it may travel in a URL's userinfo.
    const password = randomBytes(32).toString('base64url');
    const auth = rpcauth(user, password);
    await vault.set(passwordKey, password);
    await vault.set(opts.authKey, auth);

    const [storedPassword, storedAuth] = [await vault.get(passwordKey), await vault.get(opts.authKey)];
    if (storedPassword !== password || !storedAuth || !rpcauthAccepts(storedAuth, user, password)) {
      log.error(`The vault did not keep the pair: '${passwordKey}' and '${opts.authKey}' may disagree — rotate again.`);
      process.exitCode = 1;
      return;
    }
    log.success(
      `Rotated '${passwordKey}' for user ${user}; '${opts.authKey}' holds its rpcauth value${reachable ? '' : ' (direct mode)'}. ` +
        'A deployment writes both where they go.',
    );
  } catch (err) {
    warnIfHidingAFailure(err, reachable);
    log.error(`Could not rotate '${passwordKey}': ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

/**
 * `omnitron secret generate <key> [--bytes 32] [--encoding base64]`
 *
 * A key nobody should type or paste — a master key, a signing seed — made
 * where it is kept and never shown: by the daemon when it is running, by this
 * process against the same store when it is not. What is printed is the key
 * name, the length and the encoding. `secret get` reads it, on purpose, later.
 *
 * A key the vault already holds is refused, not replaced.
 */
export async function secretGenerateCommand(key: string, opts: { bytes?: string; encoding?: string }): Promise<void> {
  const bytes = opts.bytes === undefined ? 32 : Number(opts.bytes);
  const encoding = (opts.encoding ?? 'base64') as 'base64' | 'base64url' | 'hex';
  const client = createDaemonClient();
  let reachable = false;
  try {
    reachable = await client.isReachable();
    if (reachable) {
      const made = await (await secretsRpc(client)).generate({ key, bytes, encoding });
      log.success(`Generated '${made.key}': ${made.bytes} random bytes, ${made.encoding} — kept in the vault, not shown`);
      return;
    }
    // The daemon's own rules, here: the same refusal, the same bounds.
    if (!Number.isInteger(bytes) || bytes < 16 || bytes > 1024) throw new Error(`--bytes must be a whole number from 16 to 1024`);
    if (!['base64', 'base64url', 'hex'].includes(encoding)) throw new Error('--encoding must be base64, base64url or hex');
    const direct = await createDirectService();
    if ((await direct.get(key)) !== null) {
      throw new Error(`The vault already holds '${key}' — nothing was generated. Delete it first if replacing it is the intent`);
    }
    const { randomBytes } = await import('node:crypto');
    await direct.set(key, randomBytes(bytes).toString(encoding));
    log.success(`Generated '${key}': ${bytes} random bytes, ${encoding} — kept in the vault (direct mode), not shown`);
  } catch (err) {
    warnIfHidingAFailure(err, reachable);
    log.error(`Could not generate '${key}': ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

/**
 * `omnitron secret copy <from> <to>`
 *
 * A second key holding the same secret, made where it is kept — by the daemon
 * when it is running, by this process against the same store when it is not.
 * For splitting one secret into two before rotating either: the value never
 * passes through a command line, a terminal or this process's output. What is
 * printed is the two key names. A `to` the vault already holds is refused.
 */
export async function secretCopyCommand(from: string, to: string): Promise<void> {
  const client = createDaemonClient();
  try {
    if (await client.isReachable()) {
      await (await secretsRpc(client)).copy({ from, to });
      log.success(`Copied '${from}' to '${to}' — kept in the vault, not shown`);
      return;
    }
    const direct = await createDirectService();
    await direct.copy(from, to);
    log.success(`Copied '${from}' to '${to}' — kept in the vault (direct mode), not shown`);
  } catch (err) {
    // No fallback to the file behind a running daemon: it holds the vault in
    // memory, and its next write would put back the map it had.
    log.error(`Could not copy '${from}' to '${to}': ${(err as Error).message}`);
    process.exitCode = 1;
  } finally {
    await client.disconnect();
  }
}

async function secretsRpc(
  client: ReturnType<typeof createDaemonClient>,
): Promise<IOmnitronSecretsService> {
  return client.service<IOmnitronSecretsService>('OmnitronSecrets');
}

async function createDirectService(): Promise<import('../services/secrets.service.js').SecretsService> {
  const { SecretsService } = await import('../services/secrets.service.js');
  const { DaemonStateStore } = await import('../daemon/daemon-state-store.service.js');
  const { DEFAULT_DAEMON_CONFIG, DEFAULT_SECRETS_PASSPHRASE } = await import('../config/defaults.js');
  const { expandPath } = await import('../shared/paths.js');
  const dc = DEFAULT_DAEMON_CONFIG;

  // T-7 — the CLI doesn't have a daemon DI container, so we
  // construct a DaemonStateStore inline against the same SQLite
  // file the daemon uses. WAL mode + busy_timeout means a
  // concurrent daemon writer is safe; the CLI just waits up to 5s.
  const noopLogger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
     
  } as any;
  noopLogger.child = () => noopLogger;
  const store = new DaemonStateStore(noopLogger);

  const legacyPath = expandPath(dc.secrets?.path ?? '~/.omnitron/secrets.enc');
  const passphrase = dc.secrets?.passphrase ?? DEFAULT_SECRETS_PASSPHRASE;

  return new SecretsService(store, passphrase, legacyPath);
}
