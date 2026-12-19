// Pagefind can mark a whole code token when it matched only one component.
export const reads = [];
export async function search() {
  return { results: [
    ['Letter', 'A <mark>(-Z).</mark>'],
    ['Code', 'A <mark>NotFound(Text)</mark> and <mark>not_yet_ready</mark>'],
    ['English', 'A <mark>run</mark> on the track'],
    ['Documentation', 'See <mark>doc</mark>'],
    ['Accents', '<mark>RÉFÉRENCE</mark>'],
    ['Reading', '<mark>читатель</mark>'],
    ['Unmarked', 'An external snippet'],
  ].map(([title, excerpt], i) => ({
    id: String(i),
    data: async () => {
      reads.push(i);
      return { url: '/entries/' + i, meta: { title }, excerpt };
    },
  })) };
}
