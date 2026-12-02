import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { Parser } from 'tar';

/** Inspect one already decompressed tar stream. Read through EOF so the caller
 * verifies every compressed byte and the gzip trailer, including on large archives. */
export function inspectTarMembers(select) {
  const parser = new Parser({ strict: true, maxMetaEntrySize: 1024 ** 2 });
  let member;
  function drain() {
    for (let event; (event = parser.next());) {
      if (event.type === 'entry') {
        if (event.entry.ignore) throw Error('Unsupported or oversized archive entry');
        const selected = select(event.entry);
        member = selected && { finish: selected.finish, hash: createHash('sha256'), chunks: selected.retain ? [] : undefined };
      } else if (event.type === 'body' && member) {
        member.hash.update(event.data);
        member.chunks?.push(event.data);
      } else if (event.type === 'entryEnd' && member) {
        member.finish(member.hash.digest('hex'), member.chunks && Buffer.concat(member.chunks));
        member = undefined;
      }
    }
  }
  function consume(chunk, done) {
    try {
      if (chunk === undefined) parser.end();
      else parser.push(chunk);
      drain();
    } catch (error) {
      done(error);
      return;
    }
    done();
  }
  return new Writable({
    write(chunk, _encoding, done) { consume(chunk, done); },
    final(done) { consume(undefined, done); },
  });
}
