// Consecutive writes and a batch can share one set of tag memberships.
// A publication always has its own identity, even if the group is reused.
interface TagGroup {
  readonly tags: ReadonlySet<string>;
  readonly keys: string[];
}

function sameTags(group: TagGroup, input: readonly string[]): boolean {
  if (group.tags.size !== input.length) return false;
  let index = 0;
  for (const tag of group.tags) if (input[index++] !== tag) return false;
  return true;
}

export interface TagPublication {
  readonly group: TagGroup;
}

/** A reservation is invisible to invalidation until the write is acknowledged
 * or staged for write-back. Keep its capacity charged while another operation
 * removes the old entry. The reverse lookup bounds removal work to this key. */
interface Slot {
  live?: TagPublication | undefined;
  position: number;
  held: number;
  capacity: number;
  contended?: boolean;
}

export class L2TagIndex {
  private readonly byTag = new Map<string, Set<TagGroup>>();
  private recent?: TagGroup | undefined;
  // Consecutive keys often move between the same two groups. Memberships
  // change, but the groups' tag sets and their union size are immutable.
  private unionSource?: TagGroup | undefined;
  private unionSize = 0;
  private readonly slots = new Map<string, Slot>();
  private used = 0;
  private livePairs = 0;

  readonly limit = 50_000;

  get stats() {
    return { pairs: this.livePairs, reserved: this.used - this.livePairs, limit: this.limit };
  }

  snapshot(input: readonly string[], key?: string): TagPublication {
    // Check the last live group and the key's own group. Compare values
    // because callers may change the same input array between writes.
    if (this.recent && sameTags(this.recent, input)) return { group: this.recent };
    const own = key === undefined ? undefined : this.slots.get(key)?.live?.group;
    if (own && own !== this.recent && sameTags(own, input)) return { group: own };
    const tags = new Set<string>();
    for (const tag of input) {
      tags.add(tag);
      if (tags.size > this.limit) break;
    }
    return { group: { tags, keys: [] } };
  }

  *keysFor(tag: string): IterableIterator<string> {
    const groups = this.byTag.get(tag);
    if (groups) for (const group of groups) yield* group.keys;
  }

  reserve(key: string, { group }: TagPublication): boolean {
    const tags = group.tags;
    const existing = this.slots.get(key);
    const slot: Slot = existing ?? { held: 0, capacity: 0, position: 0 };
    let required = tags.size;
    // During write-back or after a lost acknowledgement either the old
    // or the new value could exist. Reserve the union before sending.
    if (slot.held) required += slot.capacity;
    else if (slot.live && slot.live.group !== group) {
      const previous = slot.live.group;
      if (group === this.recent && previous === this.unionSource) required = this.unionSize;
      else {
        for (const tag of previous.tags) if (!tags.has(tag)) required++;
        if (group === this.recent) {
          this.unionSource = previous;
          this.unionSize = required;
        }
      }
    }
    const extra = Math.max(0, required - slot.capacity);
    if (this.used + extra > this.limit) return false;
    this.used += extra;
    slot.capacity += extra;
    if (slot.held) slot.contended = true;
    slot.held++;
    if (!existing) this.slots.set(key, slot);
    return true;
  }

  release(key: string): void {
    const slot = this.slots.get(key)!;
    if (--slot.held === 0) this.shrink(key, slot);
  }

  private shrink(key: string, slot: Slot): void {
    const size = slot.live?.group.tags.size ?? 0;
    this.used -= slot.capacity - size;
    slot.capacity = size;
    slot.contended = false;
    if (!size) this.slots.delete(key);
  }

  current(key: string): TagPublication | undefined {
    return this.slots.get(key)?.live;
  }

  forgetIfUnchanged(key: string, expected: TagPublication | undefined): void {
    if (expected && expected === this.current(key)) this.publish(key);
  }

  captureClear(matches: (key: string) => boolean): () => void {
    const before = new Map<string, TagPublication>();
    for (const [key, slot] of this.slots) if (slot.live && matches(key)) before.set(key, slot.live);
    return () => {
      for (const [key, tags] of before) this.forgetIfUnchanged(key, tags);
    };
  }

  publish(key: string, next?: TagPublication, append = false): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    const prior = slot.live?.group;
    // Acknowledgements may arrive out of order, so retain both possible versions.
    if (prior && (append || (slot.contended && next))) {
      next = prior === next?.group
        ? { group: prior }
        : { group: { tags: new Set([...prior.tags, ...(next?.group.tags ?? [])]), keys: [] } };
    }
    slot.live = next;
    if (prior !== next?.group) {
      if (prior) this.remove(slot, prior);
      if (next) this.add(slot, key, next.group);
    }
    if (!slot.held) this.shrink(key, slot);
  }

  private add(slot: Slot, key: string, group: TagGroup): void {
    if (!group.keys.length) {
      for (const tag of group.tags) {
        let groups = this.byTag.get(tag);
        if (!groups) {
          groups = new Set();
          this.byTag.set(tag, groups);
        }
        groups.add(group);
      }
    }
    slot.position = group.keys.length;
    group.keys.push(key);
    this.livePairs += group.tags.size;
    if (this.recent !== group) {
      this.unionSource = undefined;
      this.recent = group;
    }
  }

  private remove(slot: Slot, group: TagGroup): void {
    // No ordering guarantee is needed for invalidation. Keep groups dense
    // and repair the reverse position of the key occupying the vacated slot.
    const last = group.keys.pop()!;
    if (slot.position < group.keys.length) {
      group.keys[slot.position] = last;
      this.slots.get(last)!.position = slot.position;
    }
    this.livePairs -= group.tags.size;
    if (group.keys.length) return;
    if (this.recent === group) {
      this.recent = undefined;
      this.unionSource = undefined;
    }
    if (this.unionSource === group) this.unionSource = undefined;
    for (const tag of group.tags) {
      const groups = this.byTag.get(tag)!;
      groups.delete(group);
      if (!groups.size) this.byTag.delete(tag);
    }
  }

  /** Move one candidate to the back. Only an adapter-confirmed miss can
   * reclaim it. A timer or a guessed deadline cannot prove L2 expiry. */
  candidate(): string | undefined {
    const first = this.slots.entries().next().value;
    if (!first) return undefined;
    const [key, slot] = first;
    this.slots.delete(key);
    this.slots.set(key, slot);
    return slot.held ? undefined : key;
  }
}
