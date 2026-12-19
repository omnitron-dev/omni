// Mirrors a generated bundle. Data functions are deliberately observable so the
// test can count fragment reads separately from inexpensive index lookups.
export const lumenTitleIndexes = {
  ja: 'lumen-titles.ja.0123456789abcdef.json',
  zh: 'lumen-titles.zh.1123456789abcdef.json',
};
export const calls = [];
export const reads = [];
export async function search(query, options) {
  const lang = options.filters.language;
  calls.push([query, lang]);
  return { results: Array.from({ length: 40 }, (_, index) => ({
    id: String(index),
    data: async () => {
      reads.push(index);
      return { url: '/' + lang + '/' + index, meta: { title: String(index) }, excerpt: query };
    },
  })) };
}
