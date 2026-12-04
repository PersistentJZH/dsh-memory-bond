const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const stop = new Set('的 了 和 是 时 在 我 你 该 请 或 a an the of at to in for and is what how'.split(' '))

export const searchWords = (text: string) => Array.from(segmenter.segment(text))
  .filter(token => token.isWordLike && !stop.has(token.segment))
  .map(token => token.segment)
