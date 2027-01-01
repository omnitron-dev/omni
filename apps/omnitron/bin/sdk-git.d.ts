export function consumerObjectId(value: unknown): value is string;
export function sameConsumerFormat(first: unknown, ...others: unknown[]): boolean;
export function consumerCommit(revision: string, read: (args: string[]) => Promise<string>):
  Promise<{ format: 'sha1' | 'sha256'; tree: string }>;
