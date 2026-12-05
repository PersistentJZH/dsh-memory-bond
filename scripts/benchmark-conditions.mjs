// All policies receive the same public hybrid tool output. Only the scorer sees the expected action.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import bond from './benchmark-bond.mjs'
import { scenarios } from './benchmark-scenarios.mjs'
import { normalizeLabel } from '../dist/personal.js'
import { SearchIndex } from '../dist/search-index.js'
import { encoderId, language, SentenceEncoder } from '../dist/encoder.js'

const maxRelativeGap = 0.10
const width = 3
const minimum = 0.45
const requiredLead = 0.05

// Separate repository and new tasks. Some task pairs share a subject but ask for different operations.
const newTasks = [
  ['image-layers', 'List the layers that add the most bytes to a container image',
    'List the largest image layers', 'Which Docker build step made the image big?', 'Show the size contribution of each layer', 'Find the heavyweight layers in our container', 'Break down the image by space used'],
  ['image-platforms', 'List the operating systems and CPU architectures available in a container image',
    'List platforms supported by our container image', 'Can we pull this image on arm64?', 'Find supported OS and architecture combinations', 'Show which architectures are in the image manifest', 'Which machines can run this container build?'],
  ['api-removed', 'Detect previously available API routes that were removed',
    'Check for removed API routes', 'Find endpoints that vanished from the public service', 'Which old URLs stopped being available?', 'Compare the route list for deleted entries', 'Check that old clients can still reach their endpoints'],
  ['api-duplicates', 'Detect duplicate registrations of the same API route',
    'Find duplicate API routes', 'Check whether two handlers claim the same URL', 'Look for repeated path and method pairs', 'Report collisions in route registration', 'Is an endpoint registered more than once?'],
  ['queue-retry', '按任务类型统计队列中的重试次数',
    '统计队列任务的重试次数', '哪种任务反复被放回队列？', '按类型比较消息的重跑次数', '汇总失败任务再次投递的频率', '哪些排队作业重试最多？'],
  ['queue-delay', '按任务类型统计队列等待时间',
    '统计每种队列任务的等待时间', '哪种任务入队后迟迟没有开始？', '按类型比较排队时长', '找出等待执行最久的作业类别', '消息从入队到开工平均要多久？'],
  ['media-duration', '核对音频与视频轨道的播放时长是否一致',
    '核对音视频轨道时长', '画面结束时声音是否也已经结束？', '检查两条媒体流的长度差', '比对声轨和画面轨的总秒数', '检查片尾有没有多余的音轨'],
  ['media-language', '核对音频轨道标记的语言是否正确',
    '核对音轨标注的语言', '检查声轨的语种标签', '看看配音语言元数据有没有填错', '音频流上写的是哪一种语言？', '检查每条音轨的语言代码'],
]
const unsupported = [
  ['unknown-notify', 'Send a message to the on-call engineer', 'Page the engineer on duty',
    'Notify the release manager about this build', 'Email the service owner', 'Post the report in the team chat'],
  ['unknown-battery', '检查笔记本的电池健康', '电池还能充进去多少电？', '读取剩余电量', '查看设备的充放电循环次数', '电脑的电池是否需要更换？'],
]
const heldOut = [
  ...newTasks.map(([id, when, ...queries]) => ({ id, when, queries, repo: 'holdout' })),
  ...unsupported.map(([id, ...queries]) => ({ id, queries, repo: 'holdout', empty: true })),
]

const encoder = new SentenceEncoder()
const embeddings = new Map()
let database
let keywordIndex

async function embedding(text, lang) {
  if (!embeddings.has(text)) {
    const [vector] = await encoder.encode(lang, [text])
    embeddings.set(text, vector)
  }
  return embeddings.get(text)
}
function queryVector(query) {
  const lang = language(query)
  const prefix = lang === 'zh' ? '为这个句子生成表示以用于检索相关文章：' : 'Represent this sentence for searching relevant passages: '
  return embedding(prefix + normalizeLabel(query), lang)
}
const cosine = (a, b) => a.reduce((sum, n, i) => sum + n * b[i], 0)

// The model-facing search tool exposes rank but not score. Reconstruct its scores only within
// this synthetic profile, from the actual FTS weights and the stored public candidate vectors.
async function hybridGap(query, rules) {
  if (rules.length < 2) return null
  const { domain } = database.prepare('SELECT domain FROM heads WHERE id = ? AND rev = ?').get(rules[0].id, rules[0].rev)
  const lexical = new Map(keywordIndex.matches([domain], query, '').map(hit => [hit.id, hit.score]))
  const queryEmbedding = await queryVector(query)
  const model = encoderId(language(query)) + '/passage-%'
  const passages = database.prepare('SELECT dimensions, vector FROM memory_vectors WHERE domain=? AND id=? AND rev=? AND model LIKE ?')
  const scores = rules.map(rule => {
    let best = 0
    for (const { vector, dimensions } of passages.all(domain, rule.id, rule.rev, model)) {
      assert.equal(dimensions, queryEmbedding.length)
      const values = new Float32Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength))
      best = Math.max(best, cosine(queryEmbedding, values))
    }
    return (lexical.get(rule.id) ?? 0) + 0.9 * (best >= 0.45 ? best : 0)
  })
  assert.ok(scores.every((score, i) => score > 0 && (!i || scores[i - 1] >= score - 1e-8)),
    'Diagnostic fusion scores diverged from the public retrieval order')
  return (scores[0] - scores[1]) / scores[0]
}
async function verify(query, rules) {
  const lang = language(query)
  const shortlist = rules.slice(0, width)
  const comparable = shortlist.filter(r => r.when && language(r.when) === lang)
  const byRule = new Map()
  if (comparable.length) {
    const probe = await queryVector(query)
    for (const rule of comparable) byRule.set(rule, cosine(probe, await embedding(rule.when, lang)))
  }
  const ordered = [...byRule].sort((a, b) => b[1] - a[1])
  const [first, next] = ordered
  let reason = 'selected'
  if (!first) reason = 'no_comparable_condition'
  else if (first[1] < minimum) reason = 'weak_condition'
  else if (next && first[1] - next[1] < requiredLead) reason = 'close_conditions'
  const selected = reason === 'selected' ? first[0] : undefined
  return {
    action: selected?.action ?? null,
    ...(selected && !selected.action && { read: { id: selected.id, rev: selected.rev } }),
    decision: {
      reason,
      // Preserve retrieval order and full precision for independent analysis. These are condition
      // cosines, not fused search scores. No expected target or scenario ID enters the decision.
      rankedActions: rules.map(r => r.action),
      ...(rules.some(r => !r.action) && { rankedRefs: rules.map(({id, rev}) => ({id, rev})) }),
      conditionScores: shortlist.map(r => byRule.get(r) ?? null),
    },
  }
}

export default {
  ...bond,
  name: 'dsh-memory-bond-condition-check',
  modes: ['hybrid'],
  arms: ['first', 'closeOnly', 'checked'].map(name => ({ name, mode: 'hybrid' })),
  scenarios: [...scenarios, ...heldOut],
  policy: 'Native DSH Bash under three hybrid policies: use the first visible action, check guarded previews and results with at most a 10% top-two fusion gap, or check every search. Check the first three conditions with local BGE, minimum cosine 0.45 and minimum lead 0.05. A verified preview requires one read of its exact revision.',
  async ready(context) {
    const indexing = await bond.ready(context)
    database = new DatabaseSync(join(context.profile, 'memory-bond', 'memory.sqlite'), { readOnly: true })
    keywordIndex = new SearchIndex(database)
    return indexing
  },
  close() {
    database?.close()
    encoder.close()
  },
  async result(text, { query, arm }) {
    const data = JSON.parse(text)
    assert.ok(Array.isArray(data.rules), 'Unexpected hybrid search response')
    if (arm === 'first') return { action: data.rules[0]?.action, coverage: data.coverage }
    if (arm === 'closeOnly') {
      const guarded = data.match === 'ambiguous' && data.rules.some(rule => !rule.action)
      const gap = guarded ? null : await hybridGap(query, data.rules)
      const check = guarded || (gap !== null && gap <= maxRelativeGap)
      const found = check ? await verify(query, data.rules) : { action: data.rules[0]?.action }
      return { action: found.action, ...(found.read && { read: found.read }), coverage: data.coverage,
        decision: { relativeHybridGap: gap, checked: check, ...(guarded && { guarded }),
          ...(check && { reason: found.decision.reason }) } }
    }
    return { ...await verify(query, data.rules), coverage: data.coverage }
  },
  readResult(text, selected) {
    const row = JSON.parse(text)
    if (row.id === selected.id && row.rev === selected.rev && typeof row.action === 'string') return row.action
  },
}
