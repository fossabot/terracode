// ANSI escape handling for terraform console output. The server streams the
// raw bytes terraform prints (color included, no -no-color), so the UI must
// both render the styling and keep clean text available to parsers.

const ESC = '\u001b'

// Matches the escape sequences a terminal would consume: CSI (SGR color codes,
// cursor movement), OSC (prompts/titles) and other two-byte escapes. Mirrors
// the server-side stripAnsi so both sides see identical clean text.
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[\\x40-\\x7e]|\\][^${ESC}\\x07]*(?:\\x07|${ESC}\\\\)|[@-Z\\\\-_])`,
  'g',
)

// Strip ANSI escape sequences so machine-readable checks (regexes, summaries)
// see exactly what a terminal would display.
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '')
}

type AnsiStyle = { bold: boolean; fg: string | null }

const DEFAULT_STYLE: AnsiStyle = { bold: false, fg: null }

// SGR foreground codes -> CSS class suffixes (see the .tf-ansi-* rules).
const FG_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const
const BRIGHT_FG_NAMES = [
  'bright-black',
  'bright-red',
  'bright-green',
  'bright-yellow',
  'bright-blue',
  'bright-magenta',
  'bright-cyan',
  'bright-white'
] as const

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Apply one SGR parameter list (the digits between ESC[ and m) to the style.
function applySgr(style: AnsiStyle, params: string[]): AnsiStyle {
  const next = { ...style }
  for (const raw of params) {
    // ECMA-48 defaults an empty parameter to 0, so a bare ESC[m resets styling.
    const code = raw === '' ? 0 : Number(raw)
    if (!Number.isFinite(code)) continue // non-numeric junk; ignore safely
    if (code === 0) {
      next.bold = DEFAULT_STYLE.bold
      next.fg = DEFAULT_STYLE.fg
      continue // parameters after a reset still apply, e.g. ESC[0;32m
    }
    if (code === 1) next.bold = true
    else if (code === 22 || code === 21) next.bold = false
    else if (code >= 30 && code <= 37) next.fg = FG_NAMES[code - 30]
    else if (code >= 90 && code <= 97) next.fg = BRIGHT_FG_NAMES[code - 90]
    else if (code === 39) next.fg = null
    // Unknown codes are ignored: they cannot corrupt the style state.
  }
  return next
}

function spanClass(style: AnsiStyle): string | null {
  const parts: string[] = []
  if (style.bold) parts.push('tf-ansi-bold')
  if (style.fg !== null) parts.push(`tf-ansi-${style.fg}`)
  return parts.length > 0 ? parts.join(' ') : null
}

// Render ANSI-styled text as escaped HTML. Every character of the input is
// HTML-escaped before it can reach the DOM, so the output only ever contains
// our own <span> wrappers — never executable markup from the command output.
//
// Streaming: callers re-render the accumulated buffer on every chunk, so an
// escape sequence split across chunks simply completes in a later render. A
// trailing incomplete sequence (buffer ends mid-escape) is dropped rather than
// shown as garbage; it either arrives complete next time or was malformed.
export function renderAnsiToHtml(text: string): string {
  const out: string[] = []
  let style = DEFAULT_STYLE
  let openClass: string | null = null // class of the currently open span, if any
  let i = 0

  const closeSpan = () => {
    if (openClass !== null) {
      out.push('</span>')
      openClass = null
    }
  }

  const emitText = (s: string) => {
    if (s === '') return
    const cls = spanClass(style)
    if (cls !== openClass) {
      closeSpan()
      if (cls !== null) {
        out.push(`<span class="${cls}">`)
        openClass = cls
      }
    }
    out.push(escapeHtml(s))
  }

  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch !== ESC) {
      // Plain run up to the next escape.
      let j = i + 1
      while (j < n && text[j] !== ESC) j++
      emitText(text.slice(i, j))
      i = j
      continue
    }

    // Escape sequence starting at i. Index directly into `text` instead of
    // slicing the remainder: copying everything after each escape made a full
    // render O(S^2) in buffer size for long colored logs.
    if (i + 1 < n && text[i + 1] === '[') {
      // CSI: ESC [ parameters/intermediates finalByte. k scans from just
      // after the introducer.
      let k = i + 2
      while (k < n && /[0-9;? -/]/.test(text[k])) k++
      const finalByte = text[k]
      if (finalByte === undefined || !/[\x40-\x7e]/.test(finalByte)) break // incomplete: drop tail
      const params = text.slice(i + 2, k).split(';')
      i = k + 1 // consume ESC + '[' + parameters/intermediates + final byte
      if (finalByte === 'm') {
        style = applySgr(style, params)
      }
      // Other CSI sequences (cursor movement etc.) are consumed and dropped.
    } else if (i + 1 < n && text[i + 1] === ']') {
      // OSC: ends with BEL or ST (ESC \). Dropped entirely.
      let k = i + 1
      while (k < n) {
        if (text[k] === '\x07') break
        if (text[k] === ESC && k + 1 < n && text[k + 1] === '\\') {
          k++
          break
        }
        k++
      }
      if (k >= n) break // incomplete: drop tail
      i = k + 1
    } else if (i + 1 < n && /[@-Z\\-_]/.test(text[i + 1])) {
      // Two-byte escape; dropped.
      i += 2
    } else if (i + 1 >= n) {
      // A lone trailing ESC may be the start of a sequence that completes in a
      // later chunk; drop it rather than show a control character.
      break
    } else {
      // Lone ESC with no recognizable follower: keep it as literal text so
      // nothing is silently lost.
      emitText(ESC)
      i++
    }
  }

  closeSpan()
  return out.join('')
}
