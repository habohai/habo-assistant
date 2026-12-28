/**
 * Feishu only treats `<at user_id="ou_…">名字</at>` as a real mention; a plain
 * `@姓名` is just text and never notifies the person. Models write the plain
 * form, so turn it into the real one when the chat has an unambiguous member
 * with that name.
 */

/** A member name resolves to an open_id, or to `null` when the name is ambiguous. */
export type MemberNames = ReadonlyMap<string, string | null>

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Rewrite plain `@姓名` mentions inside non-code text.
 *
 * Code spans and fenced blocks are left untouched (a log or sample message may
 * contain an @ that is not addressed to anyone), and so are ambiguous names.
 * @returns the rewritten text plus the names that could not be resolved.
 */
export function resolvePlainMentions(text: string, members: MemberNames): { text: string; unresolved: string[] } {
  if (typeof text !== 'string' || text === '' || !text.includes('@')) return { text, unresolved: [] }
  const names = [...members.keys()].filter(name => name.length >= 2).sort((a, b) => b.length - a.length)
  if (names.length === 0) return { text, unresolved: [] }
  const pattern = new RegExp(`(?<![A-Za-z0-9_])@(${names.map(escapeRegExp).join('|')})`, 'g')
  const unresolved: string[] = []
  const rewrite = (part: string): string => part.replace(pattern, (match, name: string) => {
    const id = members.get(name)
    if (id === undefined || id === null) {
      if (!unresolved.includes(name)) unresolved.push(name)
      return match
    }
    return `<at user_id="${id}">${name}</at>`
  })
  const lines = text.split('\n')
  let inFence = false
  const out = lines.map(line => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      return line
    }
    if (inFence) return line
    // Inline code keeps its literal @: split on `…` and only rewrite the rest.
    return line.split(/(`[^`]*`)/g).map((part, index) => (index % 2 === 1 ? part : rewrite(part))).join('')
  })
  return { text: out.join('\n'), unresolved }
}
