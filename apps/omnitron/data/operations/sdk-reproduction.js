import { createHash } from 'node:crypto';

// Shared by the issuing controller and the isolated builder. This identifies
// an already reproduced set of bytes, not a hint to trust a package version.
export function sdkReproduction(manifestSha256, upstream, target) {
  const { repo, ref, commit, reproduced } = upstream;
  const { platform, arch, node, abi, executableSha256, libc } = target;
  const { tree, packages } = reproduced;
  const text = value => typeof value === 'string' && value.length > 0;
  if (![repo, commit, tree, platform, arch, node, abi, executableSha256, manifestSha256].every(text) ||
      !(ref === undefined || text(ref)) || !(libc === null || text(libc)) ||
      ![manifestSha256, executableSha256].every(value => /^[a-f0-9]{64}$/.test(value)) ||
      ![commit, tree].every(value => /^[a-f0-9]{40}$/.test(value)) ||
      !Array.isArray(packages) || !packages.length) throw Error('Incomplete SDK reproduction identity');
  const names = new Set();
  const inventory = packages.map(({ name, version, file, integrity }) => {
    if (![name, version, file, integrity].every(text) || names.has(name) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
      throw Error('Invalid SDK reproduction inventory');
    names.add(name);
    return [name, version, file, integrity];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const sha = createHash('sha256').update(JSON.stringify(['sdk-reproduction@1', manifestSha256, repo, ref, commit, tree,
    platform, arch, node, abi, executableSha256, libc, inventory])).digest('hex');
  return manifestSha256 + '.' + sha;
}
