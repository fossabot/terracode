// Pure helpers that turn raw terraform/infracost results into short UI status
// text (drift badge + cost section). Kept out of the component so they can be
// unit-tested without rendering.

import { stripAnsi } from './ansi'
import type { TfCostResult } from './api'

const NO_CONFIG_RE = /no configuration files/i
export const INFRACOST_KEY_RE = /INFRACOST_API_KEY/i
const MAX_DETAIL_CHARS = 1200

export type DriftOutcome = {
  status: 'ok' | 'drifted' | 'error'
  message?: string
}

// Map a drift check result to the badge state. drifted===null means the check
// itself failed; when terraform says there is no configuration at all we say so
// instead of showing a bare exit code (empty project folders are common).
export function driftOutcome(res: {
  drifted: boolean | null
  timedOut: boolean
  exitCode: number | null
  output: string
}): DriftOutcome {
  if (res.drifted === false) return { status: 'ok' }
  if (res.drifted === true) return { status: 'drifted' }
  if (res.timedOut) return { status: 'error', message: 'timed out' }
  const code = res.exitCode ?? '?'
  // Stripped: colored output can carry escape codes inside the phrase.
  if (NO_CONFIG_RE.test(stripAnsi(res.output))) {
    return { status: 'error', message: 'no Terraform configuration in this folder yet' }
  }
  return { status: 'error', message: `plan exited with code ${code}` }
}

// Human-readable reason for a failed cost estimate ('' when there is nothing
// extra to show). Folds the JSON error/warning notes and the raw output
// (ANSI-stripped, capped) into one block.
export function costFailureDetail(result: TfCostResult): string {
  if (result.totalMonthlyCost !== null) return ''
  const notes = [...result.errors, ...result.warnings].join('\n')
  const raw = stripAnsi(result.output ?? '').trim()
  const text = [notes, raw].filter(Boolean).join('\n\n')
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text
}

// True when the failure is specifically a missing Infracost API key.
export function costNeedsApiKey(result: TfCostResult): boolean {
  if (result.totalMonthlyCost !== null) return false
  const all = [...result.errors, ...result.warnings].join('\n') + '\n' + (result.output ?? '')
  return INFRACOST_KEY_RE.test(all)
}

// --- Drift details ----------------------------------------------------------
// A tailored breakdown of what a drift check (terraform plan -detailed-exitcode)
// actually changed: one entry per affected resource with its action and the
// attribute-level differences, parsed from the plan text. Pure + ANSI-stripped
// so it is unit-testable without rendering.

export type DriftChange = { op: '+' | '~' | '-' | '-/+'; attr: string; from?: string; to?: string }
export type DriftResource = { address: string; action: 'add' | 'update' | 'destroy' | 'replace' | 'read'; changes: DriftChange[] }
// partial=true means the plan text contained constructs this parser does not
// understand (unknown actions, unrecognized change lines, unterminated strings):
// the breakdown is a best-effort subset and the raw output must stay available
// for review. outputChanges carries the "Changes to Outputs:" entries parsed on
// their own so mixed plans keep every output change instead of dropping it.
export type DriftDetails = { resources: DriftResource[]; planLine?: string; partial?: boolean; outputChanges?: DriftChange[] }

// "  # aws_instance.web will be created" / "... must be replaced" /
// "data.aws_ami.latest will be read" (a data-source read is not a change).
const DRIFT_HEADER_RE = /^\s*#\s+(.+?)\s+(?:will be|must be)\s+(.+?)\s*$/
// The resource declaration line restates the address; it is not an attribute.
const RESOURCE_DECL_RE = /^\s*[+~-]\s*resource\b/
const PLAN_LINE_RE = /^Plan:\s*\d+ to add/
// Sections that end resource parsing: their lines are never attributes of the
// last-seen resource (output changes must not leak into it).
const OUTPUT_SECTION_RE = /^Changes to Outputs:/

// Index of the first " -> " that sits outside quoted strings, or -1. Values can
// contain arrows and escaped quotes ("a -> b", "say \"hi\""), so a plain
// indexOf would split inside them.
function arrowIndexOutsideQuotes(value: string): number {
  let inQuote = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '\\' && inQuote) {
      i++ // escaped character inside the string: skip it
      continue
    }
    if (ch === '"') {
      inQuote = !inQuote
      continue
    }
    if (!inQuote && value.startsWith(' -> ', i)) return i
  }
  return -1
}

function isSpaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t'
}

// Characters allowed inside an attribute name: identifiers, dots and brackets of
// nested paths plus the quotes of map keys (tags["Env"], metadata.0.owner).
const ATTR_CHAR_RE = /[A-Za-z0-9_.[\]"']/

function isAttrChar(ch: string): boolean {
  return ATTR_CHAR_RE.test(ch)
}

// One plan line as seen by the parser: an attribute change ("+ ami = ..."), a
// nested-block declaration ("+ capacity_reservation_specification {") or null
// when the line carries no action prefix at all.
type ScannedLine =
  | { kind: 'change'; op: '+' | '~' | '-'; attr: string; value: string }
  | { kind: 'block' }
  | null

// Hand-rolled linear scan of one change line — deliberately NOT a regex with
// nested quantifiers: the old attribute pattern backtracked exponentially on
// lines without "=" (a block declaration such as
// "+ capacity_reservation_specification {" took seconds and froze rendering).
// This scanner visits every character at most once. Quoted map keys and nested
// paths keep working: brackets nest, and quotes may contain "=".
function scanPlanLine(raw: string): ScannedLine {
  const n = raw.length
  let i = 0
  while (i < n && isSpaceChar(raw[i])) i++
  const op = raw[i]
  if (op !== '+' && op !== '~' && op !== '-') return null
  i++
  while (i < n && isSpaceChar(raw[i])) i++
  // Attribute name: identifier chars, dots, brackets and quoted map keys. A
  // "=" outside brackets/quotes ends it; so does any character that cannot be
  // part of a name (which also rejects lines like "+ some weird construct").
  const attrStart = i
  let bracketDepth = 0
  let inQuote = false
  while (i < n) {
    const ch = raw[i]
    if (inQuote) {
      if (ch === '\\') i += 2 // escaped character inside the quoted key
      else {
        if (ch === '"') inQuote = false
        i++
      }
      continue
    }
    if (ch === '"') {
      inQuote = true
      i++
    } else if (ch === '[') {
      bracketDepth++
      i++
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--
      i++
    } else if ((ch === '=' && bracketDepth === 0) || !isAttrChar(ch)) {
      break
    } else {
      i++
    }
  }
  const attr = raw.slice(attrStart, i).trim()
  if (attr === '') return null
  // What follows the name decides the line kind: "{" opens a nested block,
  // "=" starts an attribute change, anything else is not a plan line we know.
  while (i < n && isSpaceChar(raw[i])) i++
  const next = raw[i]
  if (next === '{') return { kind: 'block' }
  if (next !== '=') return null
  i++
  while (i < n && isSpaceChar(raw[i])) i++
  return { kind: 'change', op: op as '+' | '~' | '-', attr, value: raw.slice(i).trim() }
}

// Counts the "{" and "}" that are structural — outside quoted strings, with
// backslash escapes honored — so a value like '+ input = "}' cannot end the
// resource block early and discard the attributes that follow it.
// unterminated=true means the line ends inside a quote: an incomplete construct
// the parser flags as partial instead of guessing about.
function countStructuralBraces(raw: string): { opens: number; closes: number; unterminated: boolean } {
  let opens = 0
  let closes = 0
  let inQuote = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inQuote) {
      if (ch === '\\') i++ // escaped character: skip the next one
      else if (ch === '"') inQuote = false
      continue
    }
    if (ch === '"') inQuote = true
    else if (ch === '{') opens++
    else if (ch === '}') closes++
  }
  return { opens, closes, unterminated: inQuote }
}

// Splits a scanned change value on its first arrow outside quoted strings.
function toDriftChange(scanned: { op: '+' | '~' | '-'; attr: string; value: string }): DriftChange {
  const arrow = arrowIndexOutsideQuotes(scanned.value)
  return arrow === -1
    ? { op: scanned.op, attr: scanned.attr, to: scanned.value }
    : { op: scanned.op, attr: scanned.attr, from: scanned.value.slice(0, arrow), to: scanned.value.slice(arrow + 4) }
}

// A heredoc value opens with "<<MARKER" or "<<-MARKER" (the "-" allows the
// terminator to be indented). Terraform renders it across several lines:
//   + content = <<-EOT
//         body line
//     EOT
// The body must not be interpreted as plan structure — a "}" inside it cannot
// close the resource, and its lines are neither headers nor attributes. This
// matches the opening marker only at the end of a scanned change value. Group 1
// captures the full opening token ("<<-EOT" / "<<EOT") so the preserved value
// keeps terraform's exact form; group 2 is just the marker name.
const HEREDOC_OPEN_RE = /(<<-?[A-Za-z_][A-Za-z0-9_]*)\s*$/

// True when `line` is the terminator of the heredoc opened with `marker`: the
// trimmed line equals the marker exactly (terraform indents it, "<<-" permits
// that). Returns false for empty lines and near-misses.
function isHeredocTerminator(line: string, marker: string): boolean {
  return line.trim() === marker
}

// Extracts the heredoc opening token ("<<-EOT" / "<<EOT") and its marker name
// from a scanned change value when the value opens one. Returns null for
// ordinary values. The token is at the end of the value because terraform
// prints nothing after the opening tag.
function heredocOpenOf(value: string): { open: string; marker: string } | null {
  const m = HEREDOC_OPEN_RE.exec(value)
  if (m === null) return null
  // The marker name is the token without its "<<-" / "<<" prefix.
  return { open: m[1], marker: m[1].replace(/^<<-?/, '') }
}

export function parseDriftDetails(output: string): DriftDetails {
  const resources: DriftResource[] = []
  const outputChanges: DriftChange[] = []
  let current: DriftResource | null = null
  let planLine: string | undefined
  let partial = false
  // Brace depth inside the current resource block: attributes are only collected
  // while depth > 0, and a line closing back to depth 0 ends the block. Nested
  // blocks (ingress { … }, tags { … }) keep depth above zero so their closing
  // braces do not prematurely end parsing. Only structural braces count (see
  // countStructuralBraces), so "}" inside a value cannot end a resource early.
  let depth = 0
  // True between "Changes to Outputs:" and the next section boundary: those
  // lines are parsed into outputChanges instead of being dropped or attached to
  // the last resource.
  let inOutputs = false
  // Heredoc state: when non-null we are inside a multiline string body opened by
  // `heredocMarker`. Body lines are skipped wholesale — they never affect brace
  // depth, headers, section boundaries or attribute parsing — until the matching
  // terminator line arrives. `heredocBody` accumulates the value so a fully
  // captured heredoc can be preserved; an unterminated one flags partial.
  let heredocMarker: string | null = null
  let heredocBody = ''
  // The change waiting for its heredoc body to finish (resource or output list).
  // Set when a change value opens a heredoc; finalized on the terminator line.
  let pendingHeredoc: { into: DriftChange[]; change: DriftChange; open: string } | null = null
  const lines = stripAnsi(output).split('\n')
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li]
    // Inside a heredoc body: only look for the terminator. Everything else is
    // opaque string content, so braces/quotes/headers in it are ignored.
    if (heredocMarker !== null) {
      if (isHeredocTerminator(raw, heredocMarker)) {
        // Heredoc fully captured: preserve the complete multiline value. The
        // body is joined with newlines; terraform's exact opening token is kept
        // so the value reads as it was printed ("<<-EOT" or "<<EOT").
        if (pendingHeredoc !== null) {
          pendingHeredoc.change.to = `${pendingHeredoc.open}\n${heredocBody}`
          pendingHeredoc.into.push(pendingHeredoc.change)
          pendingHeredoc = null
        }
        heredocMarker = null
        heredocBody = ''
      } else {
        heredocBody += (heredocBody === '' ? '' : '\n') + raw
      }
      continue
    }
    const header = DRIFT_HEADER_RE.exec(raw)
    if (header !== null) {
      const phrase = header[2].toLowerCase()
      // Only the four known plan actions are classified; anything else (e.g. a
      // data-source read) is reported as unsupported instead of being guessed
      // as an in-place update.
      let action: DriftResource['action'] | null = null
      if (phrase.includes('created')) action = 'add'
      else if (phrase.includes('destroyed')) action = 'destroy'
      else if (phrase.includes('replaced')) action = 'replace'
      else if (phrase.includes('updated in-place') || phrase.includes('updated in place')) action = 'update'
      else if (phrase.includes('read')) action = 'read'
      if (action === null) partial = true
      current = { address: header[1].trim(), action: action ?? 'update', changes: [] }
      depth = 0
      inOutputs = false
      resources.push(current)
      continue
    }
    const trimmed = raw.trim()
    // Section boundaries reset the active resource: everything after them belongs
    // to no resource, so output changes can never be attached to one.
    if (OUTPUT_SECTION_RE.test(trimmed)) {
      current = null
      depth = 0
      inOutputs = true
      continue
    }
    if (planLine === undefined && PLAN_LINE_RE.test(trimmed)) {
      planLine = trimmed
      current = null
      depth = 0
      inOutputs = false
      continue
    }
    // Structural braces only: quotes and escapes are respected so a "}" inside
    // a value does not end the resource block. An unterminated quote means an
    // incomplete construct — flag it rather than guess.
    const braces = countStructuralBraces(raw)
    if (braces.unterminated) partial = true
    if (inOutputs) {
      // Output changes are parsed separately and kept, never silently dropped.
      const scanned = scanPlanLine(raw)
      if (scanned !== null && scanned.kind === 'change') {
        const open = heredocOpenOf(scanned.value)
        if (open !== null) {
          // Heredoc output value: hold the change until its body is captured.
          pendingHeredoc = { into: outputChanges, change: toDriftChange({ ...scanned, value: '' }), open: open.open }
          heredocMarker = open.marker
          heredocBody = ''
        } else {
          outputChanges.push(toDriftChange(scanned))
        }
      } else if (/^\s*[+~-]\s/.test(raw)) partial = true
      continue
    }
    if (current === null) continue
    // A line that closes the resource block ends attribute collection. Counting
    // first keeps nested closers (depth stays > 0) inside the same resource;
    // lines that only open blocks keep depth growing so their contents parse.
    if (braces.closes > 0 && depth + braces.opens - braces.closes <= 0 && depth > 0) {
      current = null
      depth = 0
      continue
    }
    depth = Math.max(0, depth + braces.opens - braces.closes)
    const scanned = scanPlanLine(raw)
    if (scanned === null || scanned.kind !== 'change') {
      // An op-prefixed line we cannot read is a construct this parser does not
      // support: flag the breakdown as partial rather than dropping it silently.
      // Block declarations ("+ foo {") are understood structure, not changes.
      if (scanned === null && /^\s*[+~-]\s/.test(raw) && !RESOURCE_DECL_RE.test(raw)) partial = true
      continue
    }
    const open = heredocOpenOf(scanned.value)
    if (open !== null) {
      // Heredoc attribute value: hold the change until its body is captured so
      // the resource block stays open across the multiline string.
      pendingHeredoc = { into: current.changes, change: toDriftChange({ ...scanned, value: '' }), open: open.open }
      heredocMarker = open.marker
      heredocBody = ''
      continue
    }
    current.changes.push(toDriftChange(scanned))
  }
  // An unterminated heredoc (no terminator before end of output) is an
  // incomplete construct: flag partial so the raw output stays available, and
  // drop the pending change rather than presenting a truncated value.
  if (heredocMarker !== null) {
    partial = true
    pendingHeredoc = null
  }
  const details: DriftDetails = { resources, planLine }
  if (outputChanges.length > 0) details.outputChanges = outputChanges
  return partial ? { ...details, partial: true } : details
}
