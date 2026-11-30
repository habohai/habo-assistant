/**
 * Outbound layout checks for Feishu replies.
 *
 * These never block or rewrite a message: the prompt asks the model for a
 * skimmable shape, and this module only reports when the result ignored it, so
 * the guidance can be judged by data instead of impressions.
 */

/** One layout rule a reply did or did not follow. */
export interface LayoutViolation {
  rule: 'too-long' | 'unbroken-paragraph' | 'tiny-code-block'
  detail: string
}

/** Longest paragraph, in characters, before it should have been split. */
const PARAGRAPH_LIMIT = 120
/** Longest whole reply we ask for; well beyond it means the guidance was skipped. */
const REPLY_LIMIT = 300
/** A fence wrapping this few content lines is a status box, not code. */
const SMALL_FENCE_LINES = 3

/** Paragraphs of a reply, ignoring fenced code so a log block is not "a paragraph". */
function proseParagraphs(text: string): string[] {
  const out: string[] = []
  let inFence = false
  let current: string[] = []
  const flush = (): void => {
    const joined = current.join(' ').trim()
    if (joined !== '') out.push(joined)
    current = []
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      flush()
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // A bullet or heading starts a new visual block.
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line) || /^#{1,6}\s/.test(line) || line.trim() === '') {
      flush()
      if (line.trim() !== '') current.push(line.trim())
      continue
    }
    current.push(line.trim())
  }
  flush()
  return out
}

/** Content line count inside the first fenced block, if the reply opens with one. */
function smallFence(text: string): number | undefined {
  const match = /```[^\n]*\n([\s\S]*?)```/.exec(text)
  if (match === null) return undefined
  const lines = (match[1] ?? '').split('\n').filter(line => line.trim() !== '')
  return lines.length
}

/**
 * Report how one outbound message departs from the group-readable shape.
 *
 * @param text - the exact text about to be sent.
 * @returns violations, in a stable order; empty means the message is fine.
 */
export function lintLayout(text: string): LayoutViolation[] {
  if (typeof text !== 'string' || text.trim() === '') return []
  const violations: LayoutViolation[] = []
  const length = text.trim().length
  if (length > REPLY_LIMIT) {
    violations.push({ rule: 'too-long', detail: `${length} chars > ${REPLY_LIMIT}` })
  }
  const longest = proseParagraphs(text).reduce((max, paragraph) => Math.max(max, paragraph.length), 0)
  if (longest > PARAGRAPH_LIMIT) {
    violations.push({ rule: 'unbroken-paragraph', detail: `paragraph of ${longest} chars` })
  }
  const fence = smallFence(text)
  if (fence !== undefined && fence <= SMALL_FENCE_LINES) {
    violations.push({ rule: 'tiny-code-block', detail: `code block of ${fence} line(s)` })
  }
  return violations
}
