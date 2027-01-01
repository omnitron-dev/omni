// These IDs belong only to the consumer. The framework and runtime still
// use the release repository's SHA-1 commits, even in a SHA-256 checkout.
export const consumerObjectId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export function sameConsumerFormat(first, ...others) {
  return consumerObjectId(first) && others.every(id => consumerObjectId(id) && id.length === first.length);
}

export async function consumerCommit(revision, read) {
  if (!consumerObjectId(revision)) throw Error('Expected a full consumer Git commit');
  // A 40-digit prefix can resolve in a SHA-256 repository. Require the full
  // stored commit itself, not an abbreviation or a tag that peels to it.
  const result = await read(['rev-parse', '--show-object-format=storage', revision + '^{commit}', revision + '^{tree}']);
  const [format, commit, tree, extra] = result.trimEnd().split('\n');
  if (extra !== undefined || commit !== revision || !sameConsumerFormat(commit, tree) ||
      format !== (commit.length === 40 ? 'sha1' : 'sha256'))
    throw Error('Consumer Git commit and tree must match the repository object format');
  return { format, tree };
}
