import { createHash } from 'node:crypto';

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }

/** Exact server-only channel names for one corpus, including Redis ACLs. */
export function liveEditChannels(corpusId: string) {
  if (typeof corpusId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(corpusId))
    throw new Error('Live editing requires a stable corpusId (1–128 characters)');
  const corpus = sha256(corpusId);
  return { corpus, edits: 'lumen.live-edit.' + corpus, presence: 'lumen.presence.' + corpus } as const;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const DIGEST = /^[0-9a-f]{64}$/;
