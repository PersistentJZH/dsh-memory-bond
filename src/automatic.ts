const noStore =
  /(?:不要|别|不用|不需要|不许|禁止|请勿|无需)(?:再|把.{0,24})?(?:记住|记下|记录|记忆|保存|存储|存下|记到|加入记忆|记入)|别记|不要记|(?:不用|不必|无需)记|请忘(?:掉|记)|不留(?:记录|记忆)|忘(?:记|掉)我的|(?:清除|删除|移除).{0,12}(?:记忆|记录|名字|姓名|偏好)|\b(?:do not|don['’]t|never)\s+(?:ever\s+)?(?:remember|memorize|save|store|retain|record|keep)|\b(?:forget|erase|delete|remove)\s+(?:this|that|my|the (?:memory|name|preference))|\b(?:not for (?:memory|storage)|off the record|private browsing)\b|\b(?:do not|don['’]t) want.{0,25}(?:saved|stored|remembered|retained)/iu
const secret =
  /(?:令牌|(?:api\s*)?token|one[- ]time code|otp|pin)\s*(?:[是为:=]|is\b)\s*\S|\b(?:password|passwd|passphrase|secret|private key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|seed phrase|verification code|recovery code)\b|\bauthorization\s*:[ \t]*\S|-----BEGIN\s+[^\n]*KEY-----|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.)/iu
// Recognized provider credentials and credential-bearing URIs are excluded from retention and team exports.
const credentialValue =
  /-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{10,}|rk_test_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:LTAI|AKID)[A-Za-z0-9]{12,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.)\b|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@|\b(?:password|passwd|passphrase|secret|private[ _-]?key|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|token|authorization)\b\s*(?:[:：=]|is\b)\s*\S+/iu
// The complete academic noun 密码学 ends at a word delimiter. Keep the conservative
// credential interpretation for a possessive label, an assignment, or an unseparated value.
const credentialLabel = /的密码|密码(?!学(?=$|[\s。！？，、；（）「」“”.!?,;()]))|口令|密钥|私钥|助记词|验证码|访问令牌|安全码/u

export function containsCredential(text: string): boolean {
  return credentialValue.test(text) || credentialLabel.test(text)
}
// The footer delimits the transferred text even when the user appends a new instruction.
const handoffFooter = /\n\n<!-- dsh-memory-bond:handoff [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12} -->(?=\s|$)/gi
export function handoffBlockEnd(text: string): number {
  if (!text.startsWith('# Task handoff\n\nGoal: ') && !text.startsWith('# 任务交接\n\n目标：')) return 0
  let end = 0
  for (const match of text.matchAll(handoffFooter)) end = match.index + match[0].length
  return end
}
export function isHandoffMessage(text: string): boolean {
  return handoffBlockEnd(text) > 0
}
export function hasProtectedContent(text: string): boolean {
  return noStore.test(text) || secret.test(text) || containsCredential(text) || /(?:^|\s)--(?:token|authorization|auth|credential)\s+\S/iu.test(text)
}
export function skipsAutomaticMemory(text: string): boolean {
  return text.length > 32000 || isHandoffMessage(text) || hasProtectedContent(text)
}
export function skipsUserMemory(text: string): boolean {
  const end = handoffBlockEnd(text)
  const authored = end ? text.slice(end).trim() : text
  return authored.length > 32000 || (end > 0 && !authored) || hasProtectedContent(text)
}

export function refusesAutomaticMemory(text: string): boolean {
  return noStore.test(text)
}
