import { split } from '../research/changes.js';
import type { ResearchEdit } from './collaboration.js';

export interface ResearchSelection {
  readonly anchor: number;
  readonly head: number;
}

export interface ResearchLiveSelection extends ResearchSelection {
  readonly revision: number;
  readonly hash: string;
}

export interface ResearchPeerSelection extends ResearchSelection {
  /** Opaque subscription identity. This is never a user ID. */
  readonly id: string;
}

export interface ResearchLivePeer extends ResearchLiveSelection {
  readonly id: string;
}

const empty: readonly ResearchPeerSelection[] = Object.freeze([]);
interface Version {
  revision: number;
  hash: string;
  content: string;
}

function point(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validSelection(source: string, { anchor, head }: ResearchSelection) {
  return (
    point(anchor) &&
    point(head) &&
    anchor <= source.length &&
    head <= source.length &&
    !split(source, anchor) &&
    !split(source, head)
  );
}

function shift(at: number, edit: ResearchEdit) {
  return at < edit.from ? at : edit.from + edit.patch.length + Math.max(0, at - edit.to);
}

// Snapshots travel independently of the edit log. Keep at most the latest set
// until its verified revision arrives. Never apply a future offset to old text.
export class PeerSelections {
  private raw: readonly ResearchLivePeer[] = [];
  private current = empty;
  private listeners = new Set<() => void>();
  private version?: Version;
  private edits?: readonly ResearchEdit[];
  private tail?: ResearchEdit;

  get = () => this.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  receive(peers: readonly ResearchLivePeer[]) {
    const ids = new Set<string>();
    const valid =
      Array.isArray(peers) &&
      peers.length <= 1024 &&
      peers.every((p) => {
        if (!p || typeof p.id !== 'string' || !/^[\w.:-]{1,128}$/.test(p.id) || ids.has(p.id)) return false;
        ids.add(p.id);
        return (
          point(p.revision) &&
          point(p.head) &&
          point(p.anchor) &&
          typeof p.hash === 'string' &&
          /^[a-f0-9]{64}$/.test(p.hash)
        );
      });
    this.raw = valid ? peers.map(({ id, revision, hash, anchor, head }) => ({ id, revision, hash, anchor, head })) : [];
    this.version = undefined;
  }

  project(base: Version | undefined, queue: readonly ResearchEdit[]) {
    if (base && base === this.version && queue === this.edits && this.tail === queue.at(-1)) return;
    this.version = base;
    this.edits = base ? queue : undefined;
    this.tail = base ? queue.at(-1) : undefined;
    const visible: ResearchPeerSelection[] = [];
    if (base)
      for (const peer of this.raw) {
        if (peer.revision !== base.revision || peer.hash !== base.hash || !validSelection(base.content, peer)) continue;
        let { anchor, head } = peer;
        for (const edit of queue) {
          anchor = shift(anchor, edit);
          head = shift(head, edit);
        }
        visible.push(Object.freeze({ id: peer.id, anchor, head }));
      }
    if (
      visible.length === this.current.length &&
      visible.every(({ id, head, anchor }, i) => {
        const old = this.current[i]!;
        return id === old.id && head === old.head && anchor === old.anchor;
      })
    )
      return;
    this.current = visible.length ? Object.freeze(visible) : empty;
    for (const listener of this.listeners) listener();
  }
}
