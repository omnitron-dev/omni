/** Full native Git object name. Compare with the repository's resolved OID
 * before acting on it, since Git can also resolve unique abbreviations. */
export function isGitOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
