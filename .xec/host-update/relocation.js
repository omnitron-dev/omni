import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { privateFile } from '../release/stack-auto.js';
import { digest, inventory, requireHostHealth } from './inventory.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = ok => { if (!ok) throw Error('Unconfirmed historical release relocation'); };

// Operator-reviewed evidence of a past direct installation. Never infer a
// relocation from the currently observed difference or authorize a launch.
export async function historicalRelocation(file, journal) {
  const { receipt, source, externalReview, ownerCommit, targetCommit, nodeId } = journal;
  check(journal.phase === 'accepted' && journal.pending === undefined && ownerCommit === journal.backendCommit &&
    digest(externalReview) && receipt?.phase === 'accepted' && receipt.review === externalReview &&
    receipt.hostReview === journal.hostReview);
  const pins = [];
  const open = async (name, pin) => {
    await privateFile(name);
    const handle = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat({ bigint: true });
      check(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= 1024n * 1024n &&
        (stat.mode & 0o077n) === 0n && stat.uid === BigInt(process.getuid()));
      const bytes = await handle.readFile(), sha256 = sha(bytes);
      await privateFile(name);
      const after = await fs.lstat(name, { bigint: true });
      check(['dev', 'ino', 'ctimeNs', 'size'].every(field => stat[field] === after[field]) &&
        BigInt(bytes.length) === stat.size && !pins.some(p => p.file === name));
      if (pins.length) check(same(pin, { file: name, sha256 }));
      pins.push({ file: name, sha256, identity: [stat.dev, stat.ino, stat.ctimeNs].map(String) });
      return parseStrict(bytes);
    } finally { await handle.close(); }
  };
  const policy = await open(file);
  const { before, after, comparison } = policy;
  check(same(policy, { schema: 1, kind: 'historical-relocation', externalReview, hostReview: journal.hostReview,
    inboxId: journal.inboxId, revision: journal.revision, nodeId, before, after, comparison }) &&
    [before, after].every(pair => Array.isArray(pair) && pair.length === 2));
  const load = pin => open(pin.file, pin);
  const compare = await load(comparison);
  let time = 0, lastSource = 0;
  const observe = (status, commit) => {
    const sample = inventory(status, nodeId, commit);
    check(status.build?.commit === commit && status.build.dirty === false);
    time = requireHostHealth(status, sample, time);
    const launches = sample.apps.map(app => {
      const release = status.apps.find(row => row.name === app.name).release;
      const at = Date.parse(release.observedAt);
      check(at > lastSource && at <= time && new Date(at).toISOString() === release.observedAt &&
        app.origin.state === 'confirmed' && same(release, { ...app.origin, observedAt: release.observedAt,
          launchId: app.generation, basis: 'verified-launch' }));
      return release.observedAt;
    });
    return { sample, launches };
  };
  const read = async (pin, commit) => {
    const reply = await load(pin);
    check(same(reply, { ok: true, data: reply.data }));
    return observe(reply.data, commit);
  };
  const prior = await read(before[0], ownerCommit);
  check(same(prior.sample, source) && same(prior, await read(before[1], ownerCommit)));
  lastSource = time;
  const next = await read(after[0], targetCommit);
  check(same(next, await read(after[1], targetCommit)));
  const live = next.sample;
  check(live.ownerId !== source.ownerId && live.target === source.target && live.epoch > source.epoch &&
    live.version === journal.version && same(live.stacks, source.stacks) && live.apps.length === source.apps.length);
  const names = source.apps.map(a => a.name.split('/')[2]);
  const { pairs, links } = compare;
  check(new Set(names).size === names.length && same(Object.keys(pairs), names) && Array.isArray(links) &&
    links.length === names.length && links.every(n => Number.isSafeInteger(n) && n >= 0) &&
    same(compare, { pairs, links, diff: names.map(() => 0),
      source: 'service receipts and diff -qr --no-dereference excluding only .omnitron-release.json' }));
  const shape = ({ name, instances, critical, mode, origin, children }) => ({
    name, instances, critical, mode, origin, children: children.map(({ name, type, instances }) => ({ name, type, instances })),
  });
  let relocated = false;
  for (const [i, app] of live.apps.entries()) {
    const old = source.apps[i], treeSha256 = app.origin.treeSha256;
    const changed = treeSha256 !== old.origin.treeSha256;
    check(same(pairs[names[i]], [old.origin.treeSha256, treeSha256]) && changed === (links[i] > 0) &&
      !source.apps.some(a => a.generation === app.generation) && app.restarts === 0 &&
      app.children.every(child => child.restarts === null || child.restarts === 0) &&
      same(shape(app), { ...shape(old), origin: { ...old.origin, treeSha256 } }));
    relocated ||= changed;
  }
  check(relocated);
  return { digest: sha(JSON.stringify(pins)), confirm(status) {
    check(same(observe(status, targetCommit), next));
    return live;
  } };
}
