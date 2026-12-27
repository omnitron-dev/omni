import type {
  CorpusDocument,
  CorpusMathClaim,
  CorpusMathObject,
  CorpusMathOccurrence,
  CorpusMathProof,
  CorpusMathSupport,
} from './types.js';

function key(claim: CorpusMathClaim): string {
  return JSON.stringify([claim.objectId, claim.scope, claim.fingerprint]);
}

function required(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing math publication identity');
  return value;
}

function snapshot({ objectId, scope, fingerprint }: CorpusMathClaim): CorpusMathClaim {
  return Object.freeze({ objectId: required(objectId), scope: required(scope), fingerprint: required(fingerprint) });
}

/** Validate and isolate mutable caller data before replacing any part of the graph. */
export function preparePublication(doc: CorpusDocument, math: CorpusMathObject): CorpusMathOccurrence {
  const { edition, span, proofs, claim } = math.publication!;
  if (math.docId !== undefined && math.docId !== doc.id) throw new Error('Mismatched math publication owner');
  if (!span || !Number.isSafeInteger(span.from) || !Number.isSafeInteger(span.to) || span.from < 0 || span.to <= span.from) {
    throw new Error('Invalid math publication span');
  }
  const ids = new Set<string>();
  if (!Array.isArray(proofs)) throw new Error('Missing math proof alternatives');
  const alternatives = Array.from(proofs, ({ id, premises }: CorpusMathProof) => {
    if (ids.has(required(id))) throw new Error(`Duplicate math proof "${id}"`);
    ids.add(id);
    if (!Array.isArray(premises)) throw new Error('Missing math proof premises');
    const seen = new Set<string>();
    const inputs = Array.from(premises, (premise: CorpusMathClaim) => {
      const input = snapshot(premise);
      if (input.scope !== claim.scope) throw new Error(`Mismatched scope in math proof "${id}"`);
      const identity = key(input);
      if (seen.has(identity)) throw new Error(`Duplicate premise in math proof "${id}"`);
      seen.add(identity);
      return input;
    });
    return Object.freeze({ id, premises: Object.freeze(inputs) });
  });
  return Object.freeze({
    id: JSON.stringify([doc.id, math.id]),
    docId: required(doc.id),
    anchor: required(math.id),
    locale: doc.locale,
    edition: required(edition),
    span: Object.freeze({ from: span.from, to: span.to }),
    claim: snapshot(claim),
    proofs: Object.freeze(alternatives),
  });
}

type Index = Map<string, Set<CorpusMathOccurrence>>;

function update(index: Index, id: string, occurrence: CorpusMathOccurrence, add: boolean): void {
  const entries = index.get(id);
  if (add) {
    if (entries) entries.add(occurrence);
    else index.set(id, new Set([occurrence]));
  } else if (entries?.delete(occurrence) && !entries.size) {
    index.delete(id);
  }
}

export class PublicationIndex {
  private readonly byDocument = new Map<string, CorpusMathOccurrence[]>();
  private readonly byObject: Index = new Map();
  private readonly byClaim: Index = new Map();
  private readonly dependents: Index = new Map();
  private readonly dirty = new Set<string>();
  private readonly supported = new Set<string>();

  replace(docId: string, occurrences: CorpusMathOccurrence[]): void {
    for (const old of this.byDocument.get(docId) ?? []) this.index(old, false);
    if (occurrences.length) this.byDocument.set(docId, occurrences);
    else this.byDocument.delete(docId);
    for (const occurrence of occurrences) this.index(occurrence, true);
  }

  private index(occurrence: CorpusMathOccurrence, add: boolean): void {
    const target = key(occurrence.claim);
    update(this.byObject, occurrence.claim.objectId, occurrence, add);
    update(this.byClaim, target, occurrence, add);
    for (const proof of occurrence.proofs) {
      for (const premise of proof.premises) update(this.dependents, key(premise), occurrence, add);
    }
    this.dirty.add(target);
  }

  occurrences(target: string | CorpusMathClaim): CorpusMathOccurrence[] {
    const matches = typeof target === 'string' ? this.byObject.get(target) : this.byClaim.get(key(target));
    return Array.from(matches ?? []);
  }

  citing(premise: CorpusMathClaim): CorpusMathOccurrence[] {
    return Array.from(this.dependents.get(key(premise)) ?? []);
  }

  support(claim: CorpusMathClaim): CorpusMathSupport {
    if (this.dirty.size) this.recompute();
    const target = key(claim);
    const alternatives = [];
    for (const occurrence of this.byClaim.get(target) ?? []) {
      for (const proof of occurrence.proofs) {
        alternatives.push({
          occurrenceId: occurrence.id,
          proofId: proof.id,
          missing: proof.premises.filter((premise) => !this.supported.has(key(premise))),
        });
      }
    }
    return { supported: this.supported.has(target), alternatives };
  }

  private recompute(): void {
    // Set iteration includes newly appended dependents. Retract the whole affected
    // closure first, otherwise cycles could keep a removed foundation alive.
    for (const target of this.dirty) {
      this.supported.delete(target);
      for (const dependent of this.dependents.get(target) ?? []) this.dirty.add(key(dependent.claim));
    }

    // Seed from declared foundations and unchanged claims. Each newly reached
    // claim discharges one input of every waiting proof, once per input edge.
    const waiting = new Map<string, { target: string; remaining: number }[]>();
    const ready = new Set<string>();
    for (const target of this.dirty) {
      for (const occurrence of this.byClaim.get(target) ?? []) {
        for (const proof of occurrence.proofs) {
          const pending = { target, remaining: 0 };
          for (const premise of proof.premises) {
            const input = key(premise);
            if (this.supported.has(input)) continue;
            pending.remaining++;
            const list = waiting.get(input);
            if (list) list.push(pending);
            else waiting.set(input, [pending]);
          }
          if (!pending.remaining) ready.add(target);
        }
      }
    }
    for (const target of ready) {
      this.supported.add(target);
      for (const proof of waiting.get(target) ?? []) {
        if (--proof.remaining === 0) ready.add(proof.target);
      }
    }
    this.dirty.clear();
  }
}
