/** One released reader and examples of the wire values its producer sends. */
export interface ResponseSamples {
  readonly accepts: (value: unknown) => boolean | Promise<boolean>;
  readonly samples: readonly unknown[];
}

export type ResponseOrder = 'either' | 'readers-first' | 'providers-first' | 'blocked';

export interface ResponseCompatibility {
  readonly rollout: ResponseOrder;
  readonly rollback: ResponseOrder;
  /** Zero-based indices in the next provider's samples. */
  readonly currentReaderRejectsNext: readonly number[];
  /** Zero-based indices in the current provider's samples. */
  readonly nextReaderRejectsCurrent: readonly number[];
}

/**
 * Development-time check for a single method. Only the supplied responses
 * are covered. An unavailable reader or a bad baseline cannot certify an order.
 */
export async function checkResponseCompatibility(versions: {
  readonly current: ResponseSamples;
  readonly next: ResponseSamples;
}): Promise<ResponseCompatibility> {
  type Version = keyof typeof versions;
  for (const name of ['current', 'next'] as const) {
    const { samples } = versions[name];
    if (!Array.isArray(samples) || !samples.length) throw Error('Missing ' + name + ' response samples');
  }

  async function compare(provider: Version, other: Version): Promise<number[]> {
    const rejected: number[] = [];
    const { samples } = versions[provider];
    for (let i = 0; i < samples.length; i++) {
      const label = provider + ' response sample ' + i;
      if (!Object.hasOwn(samples, i)) throw Error('Missing ' + label);
      // A decoder may normalize its input in place. Neither the other reader
      // nor a later check may see its transformed value.
      for (const reader of [provider, other]) {
        let accepted: boolean;
        try {
          accepted = await versions[reader].accepts(structuredClone(samples[i]));
        } catch {
          throw Error('Cannot check ' + label + ' with the ' + reader + ' reader');
        }
        if (typeof accepted !== 'boolean') throw Error('Expected a boolean from the ' + reader + ' reader');
        if (!accepted) {
          if (reader === provider) throw Error('Reader rejected its own ' + label);
          rejected.push(i);
        }
      }
    }
    return rejected;
  }

  const nextReaderRejectsCurrent = await compare('current', 'next');
  const currentReaderRejectsNext = await compare('next', 'current');
  const order = (readersFirst: boolean, providersFirst: boolean): ResponseOrder =>
    readersFirst ? (providersFirst ? 'either' : 'readers-first') : (providersFirst ? 'providers-first' : 'blocked');
  const readersFirst = nextReaderRejectsCurrent.length === 0;
  const providersFirst = currentReaderRejectsNext.length === 0;
  return {
    rollout: order(readersFirst, providersFirst),
    rollback: order(providersFirst, readersFirst),
    currentReaderRejectsNext,
    nextReaderRejectsCurrent,
  };
}
