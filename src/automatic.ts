import { messageText, type HostEvent } from './host.ts'

const noStore =
  /(?:不要|别|不用|不需要|不许|禁止|请勿|无需)(?:再|把.{0,24})?(?:记住|记下|记录|记忆|保存|存储|存下|记到|加入记忆|记入)|别记|不要记|(?:不用|不必|无需)记|请忘(?:掉|记)|不留(?:记录|记忆)|忘(?:记|掉)我的|(?:清除|删除|移除).{0,12}(?:记忆|记录|名字|姓名|偏好)|\b(?:do not|don['’]t|never)\s+(?:ever\s+)?(?:remember|memorize|save|store|retain|record|keep)|\b(?:forget|erase|delete|remove)\s+(?:this|that|my|the (?:memory|name|preference))|\b(?:not for (?:memory|storage)|off the record|private browsing)\b|\b(?:do not|don['’]t) want.{0,25}(?:saved|stored|remembered|retained)/iu
const secret =
  /(?:令牌|(?:api\s*)?token|one[- ]time code|otp|pin)\s*(?:[是为:=]|is\b)\s*\S|\b(?:password|passwd|passphrase|secret|private key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|seed phrase|verification code|recovery code)\b|\bauthorization\s*:[ \t]*\S|-----BEGIN\s+[^\n]*KEY-----|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.)/iu
// Recognized provider credentials and credential-bearing URIs are excluded from retention and team exports.
const credentialValue =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{10,}|rk_test_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:LTAI|AKID)[A-Za-z0-9]{12,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.)\b|\b(?:password|passwd|passphrase|secret|private[ _-]?key|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|token|authorization)\b\s*(?:[:：=]|is\b)\s*\S+/iu
// Start at the URI separator so a long run of ordinary build output is scanned once.
const credentialUri = /(?<=[a-z][a-z0-9+.-]*):\/\/[^\s/:@]+:[^\s/@]+@/iu
// The complete academic noun 密码学 ends at a word delimiter. Keep the conservative
// credential interpretation for a possessive label, an assignment, or an unseparated value.
const credentialLabel = /的密码|密码(?!学(?=$|[\s。！？，、；（）「」“”.!?,;()]))|口令|密钥|私钥|助记词|验证码|访问令牌|安全码/u

export function containsCredential(text: string): boolean {
  return credentialValue.test(text) || credentialUri.test(text) || credentialLabel.test(text)
}
type TextRange = {start:number; end:number}
const handoffMarker = /(# Task handoff\r?\n\r?\nGoal: |# 任务交接\r?\n\r?\n目标：)|\r?\n\r?\n<!-- dsh-memory-bond:handoff [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?: (\d+))? -->/gi
export function handoffBlocks(text: string): TextRange[] {
  const blocks: TextRange[] = []
  if (!text.includes('<!-- dsh-memory-bond:handoff ')) return blocks
  const headings = new Set<number>()
  let first: number | undefined
  for (const marker of text.matchAll(handoffMarker)) {
    if (marker[1]) {
      headings.add(marker.index)
      first ??= marker.index
      continue
    }
    // The body length identifies the actual opening even if other text quotes a heading.
    // Earlier cards have only the heading and UUID footer.
    const measured = marker.index - Number(marker[2])
    const start = headings.has(measured) ? measured : first
    if (start === undefined) continue
    while (blocks.length && blocks.at(-1)!.start >= start) blocks.pop()
    blocks.push({start, end:marker.index + marker[0].length})
    first = undefined
  }
  return blocks
}
export function authoredRanges(text: string): TextRange[] {
  const ranges: TextRange[] = []
  let start = 0
  for (const card of handoffBlocks(text)) {
    if (start < card.start) ranges.push({start,end:card.start})
    start = card.end
  }
  if (start < text.length) ranges.push({start,end:text.length})
  return ranges
}
export function isHandoffMessage(text: string): boolean {
  return handoffBlocks(text).length > 0
}
export function submittedHandoffCards(event: HostEvent) {
  if (event.type !== 'user/message' || event.data.source?.kind !== 'user' ||
      (event.data.role && event.data.role !== 'user') || (event.surfaceOp && event.surfaceOp !== 'append')) return []
  const text = messageText(event.data)
  return handoffBlocks(text).map(({start,end}) => text.slice(start,end))
}
export function hasProtectedContent(text: string): boolean {
  return noStore.test(text) || secret.test(text) || containsCredential(text) || /(?:^|\s)--(?:token|authorization|auth|credential)\s+\S/iu.test(text)
}
export function skipsAutomaticMemory(text: string): boolean {
  return text.length > 32000 || isHandoffMessage(text) || hasProtectedContent(text)
}
export function skipsUserMemory(text: string): boolean {
  const ranges = authoredRanges(text)
  const authored = ranges.length === 1 && ranges[0].end - ranges[0].start === text.length
    ? text : ranges.map(({start,end}) => text.slice(start,end)).join('\n').trim()
  return authored.length > 32000 || (!!text && !authored) || hasProtectedContent(text)
}

export function refusesAutomaticMemory(text: string): boolean {
  return noStore.test(text)
}
