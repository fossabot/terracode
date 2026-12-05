import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type UIEvent } from 'react'
import { escapeHtml, highlightCode } from './highlight'

type FileEditorProps = {
  value: string
  filePath: string
  // Soft-wrap long lines. The gutter stays visible: each number aligns with the
  // first visual row of its logical line (see the ghost rows in wrap mode).
  wrap?: boolean
  // Line whose number was at the top of the read-only view when Edit was clicked.
  // On mount the caret is placed there and scrolled into view, so entering edit
  // mode keeps the same lines (and their numbers) visible instead of jumping to
  // line 1. Ignored for values <= 1 (the default autoFocus position).
  initialLine?: number
  onChange: (value: string) => void
  // Find-bar open state is controlled by App so the toolbar "Find" button (next
  // to the drift badge) can drive it from any view mode.
  findOpen: boolean
  onFindRequest: () => void // Ctrl+F in the textarea — always opens
  onFindToggle: () => void // status-bar button
  onFindClose: () => void // × / Esc
  onToggleWrap?: () => void
}

const FileEditor = ({ value, filePath, wrap = false, initialLine, onChange, findOpen, onFindRequest, onFindToggle, onFindClose, onToggleWrap }: FileEditorProps): ReactElement => {
  const preRef = useRef<HTMLPreElement>(null)
  const gutterRef = useRef<HTMLPreElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const [cursor, setCursor] = useState({ line: 1, col: 1 })

  // Textarea content-box width in px. In wrap mode the gutter renders a hidden
  // ghost copy of each logical line at exactly this width so its wrapped height
  // matches the textarea's visual rows for that line (number stays aligned).
  const [contentWidth, setContentWidth] = useState(0)

  // In-file search/replace state (the bar's open/closed state lives in App).
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')

  // Note: per-file state reset happens via the `key` prop in App.tsx, which
  // remounts this component when the open file changes.

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus()
  }, [findOpen])

  // Restore the read-only view's position on mount: caret to the start of
  // `initialLine`, scrolled a few lines from the top (same convention as
  // scrollToIndex). A layout effect so the scroll lands before first paint — no
  // flash of line 1. Runs once: the key prop remounts this component per file,
  // so initialLine is fixed for its lifetime.
  useLayoutEffect(() => {
    const el = taRef.current
    if (el === null || initialLine === undefined || initialLine <= 1) return
    let pos = -1
    for (let i = 0; i < initialLine - 1; i++) {
      pos = el.value.indexOf('\n', pos + 1)
      if (pos === -1) break // past the end of the file: caret goes to the end
    }
    const idx = pos === -1 ? el.value.length : pos + 1
    el.setSelectionRange(idx, idx)
    updateCursor(el)
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 24
    el.scrollTop = Math.max(0, (initialLine - 3) * lh)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only effect; initialLine is stable per instance
  }, [])

  // Measure the textarea's content box (and track resizes) so wrap-mode gutter
  // ghosts wrap at exactly the same width as the visible text.
  useLayoutEffect(() => {
    if (!wrap) return
    const el = taRef.current
    if (el === null) return
    const measure = () => {
      const cs = getComputedStyle(el)
      setContentWidth(Math.max(0, el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [wrap])

  const matchCount = useMemo(
    () => (query === '' ? 0 : value.split(query).length - 1),
    [value, query],
  )

  // Scroll the textarea so the line containing `index` sits a few lines from
  // the top. The onScroll handler keeps the highlight/gutter overlays in sync.
  const scrollToIndex = (el: HTMLTextAreaElement, index: number) => {
    const line = value.slice(0, index).split('\n').length
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 24
    const target = Math.max(0, (line - 3) * lh)
    el.scrollTop = Math.min(target, el.scrollHeight - el.clientHeight)
  }

  // Select the next occurrence of `query` at/after the caret (wrapping around).
  // Returns the match start index, or -1 when there is no match.
  const findNext = (): number => {
    const el = taRef.current
    if (!el || query === '') return -1
    const from = Math.max(el.selectionEnd ?? 0, 0)
    let idx = value.indexOf(query, from)
    if (idx === -1) idx = value.indexOf(query) // wrap to the start
    if (idx === -1) return -1
    el.focus()
    el.setSelectionRange(idx, idx + query.length)
    scrollToIndex(el, idx)
    updateCursor(el)
    return idx
  }

  const replaceOne = () => {
    const el = taRef.current
    if (!el || query === '') return
    let start = el.selectionStart ?? 0
    let end = el.selectionEnd ?? 0
    if (value.slice(start, end) !== query) {
      const found = findNext()
      if (found === -1) return
      start = found
      end = found + query.length
    }
    onChange(value.slice(0, start) + replacement + value.slice(end))
    requestAnimationFrame(() => {
      el.selectionStart = start
      el.selectionEnd = start + replacement.length
    })
  }

  const replaceAll = () => {
    if (query === '') return
    const parts = value.split(query)
    if (parts.length <= 1) return
    onChange(parts.join(replacement))
  }

  const lines = useMemo(() => value.split('\n'), [value])
  const totalLines = lines.length

  const highlightedHtml = useMemo(() => {
    const html = highlightCode(value, filePath)
    const base = html !== null ? html : escapeHtml(value)
    // A trailing newline produces an extra (empty) line in the textarea;
    // mirror it so the overlay keeps the same height and line positions.
    return value.endsWith('\n') ? `${base}\n` : base
  }, [value, filePath])

  const gutterText = useMemo(
    () => Array.from({ length: totalLines }, (_, i) => String(i + 1)).join('\n'),
    [totalLines],
  )

  // Gutter width scales with the digit count of the last line number.
  // Shared via CSS var so .editor-wrap's margin-left matches exactly. The gutter
  // stays visible while wrapping; --content-w sizes its ghost rows (see below).
  const shellStyle = {
    '--gutter-w': `calc(${String(totalLines).length} * 0.65em + 1.3rem)`,
    ...(wrap ? { '--content-w': `${contentWidth}px` } : {}),
  } as CSSProperties

  const updateCursor = (el: HTMLTextAreaElement) => {
    // Use el.value, not the `value` prop: during a change event the prop is
    // still the previous render's value.
    const upToCaret = el.value.slice(0, el.selectionStart ?? 0).split('\n')
    setCursor({ line: upToCaret.length, col: upToCaret[upToCaret.length - 1].length + 1 })
  }

  const handleScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (preRef.current !== null) {
      preRef.current.scrollTop = e.currentTarget.scrollTop
      preRef.current.scrollLeft = e.currentTarget.scrollLeft
    }
    if (gutterRef.current !== null) {
      gutterRef.current.scrollTop = e.currentTarget.scrollTop
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      onFindRequest()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      const el = e.currentTarget
      const start = el.selectionStart
      const end = el.selectionEnd
      onChange(`${value.slice(0, start)}  ${value.slice(end)}`)
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2
      })
    }
  }

  return (
    <div>
      {findOpen && (
        <div className="find-bar">
          <input
            ref={findInputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') findNext()
              else if (e.key === 'Escape') {
                e.stopPropagation()
                onFindClose()
              }
            }}
            placeholder="Find"
            aria-label="Find in file"
          />
          <span className={`find-count${matchCount === 0 ? ' none' : ''}`}>
            {query === '' ? '' : `${matchCount} match${matchCount === 1 ? '' : 'es'}`}
          </span>
          <input
            value={replacement}
            onChange={e => setReplacement(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') replaceOne()
              else if (e.key === 'Escape') {
                e.stopPropagation()
                onFindClose()
              }
            }}
            placeholder="Replace with"
            aria-label="Replace with"
          />
          <button onClick={() => findNext()}>Next</button>
          <button onClick={replaceOne}>Replace</button>
          <button onClick={replaceAll}>All</button>
          <button title="Close find bar (Esc)" onClick={onFindClose}>
            ×
          </button>
        </div>
      )}
      <div className="editor-shell" style={shellStyle}>
        {/* Wrap mode: one row per logical line; the hidden ghost copy wraps at
            the textarea's content width so the number sits on the first visual
            row of that line. Non-wrap mode keeps a single pre (cheaper). */}
        <pre ref={gutterRef} className={`editor-gutter${wrap ? ' editor-gutter-wrap' : ''}`} aria-hidden="true">
          {wrap
            ? lines.map((line, i) => (
                <span key={i} className="gutter-row">
                  <span className="gutter-num">{i + 1}</span>
                  <span className="gutter-ghost">{line}</span>
                </span>
              ))
            : gutterText}
        </pre>
        <div className={`editor-wrap${wrap ? ' editor-wrap-on' : ''}`}>
          <pre ref={preRef} className="editor-highlight" aria-hidden="true">
            <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
          </pre>
          <textarea
            ref={taRef}
            className="editor-input"
            value={value}
            onChange={e => {
              onChange(e.target.value)
              updateCursor(e.currentTarget)
            }}
            onSelect={e => updateCursor(e.currentTarget)}
            onScroll={handleScroll}
            onKeyDown={handleKeyDown}
            autoFocus
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={`Edit ${filePath}`}
          />
        </div>
      </div>
      <div className="editor-status">
        <span>
          Ln {cursor.line}, Col {cursor.col}
        </span>
        <span>{totalLines} lines</span>
        {onToggleWrap !== undefined && (
          <button
            type="button"
            className={`find-toggle${wrap ? ' active' : ''}`}
            onClick={onToggleWrap}
            title={wrap ? 'Word wrap is on — line numbers align with the start of each logical line. Click to turn wrap off.' : 'Click to soft-wrap long lines.'}
          >
            {wrap ? 'wrap on' : 'wrap off'}
          </button>
        )}
        {!findOpen && (
          <button className="find-toggle" onClick={onFindToggle}>
            Find (Ctrl+F)
          </button>
        )}
      </div>
    </div>
  )
}

export default FileEditor
