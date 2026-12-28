/**
 * Just enough shell to read what a logged command ran: words with quotes removed, variables the
 * script itself set, and nothing taken from inside a quoted remote command or a heredoc.
 */

/** A word, or null when it depends on something the log does not show (`$(…)`, an unknown `$VAR`). */
export type Word = string | null

export interface ShellCommand {
  /** `NAME=value` in front of the command, or on its own. */
  assigns: Array<[name: string, value: Word]>
  words: Word[]
  /** The text of a here-string (`<<< text`). */
  stdin?: Word
  /** Error output is thrown away, so a failure may not show. */
  muted?: boolean
}

const ASSIGN = /^([A-Za-z_]\w*)=/

/** The simple commands of a script, in order. */
export function parseShell(script: string): ShellCommand[] {
  const commands: ShellCommand[] = []
  const vars = new Map<string, Word>([['HOME', '~']])
  const heredocs: string[] = []
  let current: ShellCommand = { assigns: [], words: [] }
  let word: Word | undefined
  let quoted = false
  /** What the next word is: an argument, or the target of a redirect. */
  let role: 'word' | 'skip' | 'mute' | 'stdin' | 'heredoc' = 'word'
  let i = 0

  const add = (text: Word) => {
    word = word === null || text === null ? null : (word ?? '') + text
  }
  const endWord = () => {
    if (word === undefined) return
    const text = word
    if (role === 'stdin') current.stdin = text
    else if (role === 'heredoc') heredocs.push(text ?? '')
    else if (role === 'mute') current.muted ||= text === '/dev/null'
    else if (role === 'word') current.words.push(text)
    word = undefined
    quoted = false
    role = 'word'
  }
  const endCommand = () => {
    endWord()
    if (current.words.length > 0 || current.assigns.length > 0) commands.push(current)
    if (current.words.length === 0 || current.words[0] === 'export') for (const [name, value] of current.assigns) vars.set(name, value)
    current = { assigns: [], words: [] }
  }
  /** Skip a balanced `(…)`, `{…}` or `` `…` `` starting at `i`; returns the text inside. */
  const skip = (open: string, close: string): string => {
    const start = ++i
    for (let depth = 1; i < script.length; i++) {
      if (script[i] === '\\') i++
      else if (script[i] === close && --depth === 0) break
      else if (script[i] === open) depth++
    }
    return script.slice(start, i++)
  }
  const expand = () => {
    const next = script[i + 1] ?? ''
    if (next === '(') { i++; skip('(', ')'); return add(null) }
    if (next === '{') {
      i++
      const name = skip('{', '}')
      return add(vars.get(name) ?? null)
    }
    const name = /^\w+/.exec(script.slice(i + 1, i + 80))?.[0]
    if (!name) { i++; return add(/[?!#$@*-]/.test(next) ? (i++, null) : '$') }
    i += 1 + name.length
    add(vars.get(name) ?? null)
  }

  while (i < script.length) {
    const c = script[i]!
    if (c === "'") {
      const end = script.indexOf("'", i + 1)
      add(script.slice(i + 1, end < 0 ? script.length : end))
      quoted = true
      i = end < 0 ? script.length : end + 1
    } else if (c === '"') {
      add('')
      quoted = true
      for (i++; i < script.length && script[i] !== '"';) {
        if (script[i] === '\\' && /["\\$`\n]/.test(script[i + 1] ?? '')) { add(script[i + 1]!); i += 2 }
        else if (script[i] === '$') expand()
        else if (script[i] === '`') { skip('`', '`'); add(null) }
        else add(script[i++]!)
      }
      i++
    } else if (c === '\\') {
      if (script[i + 1] !== '\n') add(script[i + 1] ?? '')
      i += 2
    } else if (c === '$') {
      expand()
    } else if (c === '`') {
      skip('`', '`')
      add(null)
    } else if (c === '#' && word === undefined) {
      while (i < script.length && script[i] !== '\n') i++
    } else if (c === '<' || c === '>' || (c === '&' && script[i + 1] === '>')) {
      const fd = !quoted && typeof word === 'string' && /^\d$/.test(word) ? word : undefined
      if (fd !== undefined) word = undefined
      else endWord()
      const op = /^(?:<<<|<<-?|<|&>>?|>>|>&|>\||>)/.exec(script.slice(i, i + 4))![0]
      i += op.length
      if (op === '<<<') role = 'stdin'
      else if (op.startsWith('<<')) role = 'heredoc'
      else role = fd === '2' || op.startsWith('&>') ? 'mute' : 'skip'
    } else if (c === '\n') {
      endCommand()
      i++
      for (const end of heredocs.splice(0)) {
        for (let done = false; !done && i < script.length;) {
          const eol = script.indexOf('\n', i)
          done = script.slice(i, eol < 0 ? undefined : eol).trim() === end
          i = eol < 0 ? script.length : eol + 1
        }
      }
    } else if (';&|()'.includes(c)) {
      endCommand()
      i++
    } else if (/\s/.test(c)) {
      endWord()
      i++
    } else {
      // The value of an assignment may hold quotes and variables; collect it as a word of its own.
      const assign = word === undefined && role === 'word' && (current.words.length === 0 || current.words[0] === 'export')
        ? ASSIGN.exec(script.slice(i, i + 200)) : null
      if (assign) {
        const [value, end] = readValue(i + assign[0].length)
        current.assigns.push([assign[1]!, value])
        i = end
      } else {
        add(c)
        i++
      }
    }
  }
  endCommand()
  return commands

  function readValue(from: number): [Word, number] {
    word = ''
    i = from
    while (i < script.length && !/[\s;&|()<>]/.test(script[i]!)) {
      const c = script[i]!
      if (c === "'") {
        const end = script.indexOf("'", i + 1)
        add(script.slice(i + 1, end < 0 ? script.length : end))
        i = end < 0 ? script.length : end + 1
      } else if (c === '"') {
        for (i++; i < script.length && script[i] !== '"';) {
          if (script[i] === '\\') { add(script[i + 1] ?? ''); i += 2 }
          else if (script[i] === '$') expand()
          else if (script[i] === '`') { skip('`', '`'); add(null) }
          else add(script[i++]!)
        }
        i++
      } else if (c === '$') expand()
      else if (c === '`') { skip('`', '`'); add(null) }
      else { add(c); i++ }
    }
    const value = word as Word
    word = undefined
    return [value, i]
  }
}
