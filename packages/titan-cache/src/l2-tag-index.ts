/** A reservation is invisible to invalidation until the write is acknowledged
 * or staged for write-back. Keep its capacity charged while another operation
 * removes the old entry. The reverse lookup bounds removal work to this key. */
interface Slot {
  live?: ReadonlySet<string> | undefined;
  held: number;
  capacity: number;
  contended?: boolean;
}

export class L2TagIndex {
  readonly keys = new Map<string, Set<string>>();
  private readonly slots = new Map<string, Slot>();
  private used = 0;
  private livePairs = 0;

  readonly limit = 50_000;

  get stats() {
    return { pairs: this.livePairs, reserved: this.used - this.livePairs, limit: this.limit };
  }

  reserve(key: string, tags: ReadonlySet<string>): boolean {
    const slot: Slot = this.slots.get(key) ?? { held: 0, capacity: 0 };
    let required = tags.size;
    // During write-back or after a lost acknowledgement either the old
    // or the new value could exist. Reserve the union before sending.
    if (slot.held) required += slot.capacity;
    else if (slot.live) for (const tag of slot.live) if (!tags.has(tag)) required++;
    const extra = Math.max(0, required - slot.capacity);
    if (this.used + extra > this.limit) return false;
    this.used += extra;
    slot.capacity += extra;
    if (slot.held) slot.contended = true;
    slot.held++;
    this.slots.set(key, slot);
    return true;
  }

  release(key: string): void {
    const slot = this.slots.get(key)!;
    if (--slot.held === 0) this.shrink(key, slot);
  }

  private shrink(key: string, slot: Slot): void {
    const size = slot.live?.size ?? 0;
    this.used -= slot.capacity - size;
    slot.capacity = size;
    slot.contended = false;
    if (!size) this.slots.delete(key);
  }

  current(key: string): ReadonlySet<string> | undefined {
    return this.slots.get(key)?.live;
  }

  forgetIfUnchanged(key: string, expected: ReadonlySet<string> | undefined): void {
    if (expected && expected === this.current(key)) this.publish(key);
  }

  captureClear(matches: (key: string) => boolean): () => void {
    const before = new Map<string, ReadonlySet<string>>();
    for (const [key, slot] of this.slots) if (slot.live && matches(key)) before.set(key, slot.live);
    return () => {
      for (const [key, tags] of before) this.forgetIfUnchanged(key, tags);
    };
  }

  publish(key: string, tags?: ReadonlySet<string>, append = false): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    const prior = slot.live;
    // The order acknowledgements arrive need not match the order L2 committed.
    if (prior && (append || (slot.contended && tags))) tags = new Set([...prior, ...(tags ?? [])]);
    if (prior) {
      this.livePairs -= prior.size;
      for (const tag of prior) {
        const keys = this.keys.get(tag)!;
        keys.delete(key);
        if (!keys.size) this.keys.delete(tag);
      }
    }
    slot.live = tags;
    if (tags) {
      this.livePairs += tags.size;
      for (const tag of tags) {
        let keys = this.keys.get(tag);
        if (!keys) {
          keys = new Set<string>();
          this.keys.set(tag, keys);
        }
        keys.add(key);
      }
    }
    if (!slot.held) this.shrink(key, slot);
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
