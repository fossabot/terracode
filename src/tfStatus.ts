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
// understand (unknown actions, unrecognized change lines): the breakdown is a
// best-effort subset and the raw output must stay available for review.
export type DriftDetails = { resources: DriftResource[]; planLine?: string; partial?: boolean }

// "  # aws_instance.web will be created" / "... must be replaced" /
// "data.aws_ami.latest will be read" (a data-source read is not a change).
const DRIFT_HEADER_RE = /^\s*#\s+(.+?)\s+(?:will be|must be)\s+(.+?)\s*$/
// "      + ami = "ami-123"" / "      ~ tags["Name"] = {…}" (op char, attr, value).
// The attribute may carry quoted map keys and nested paths: tags["Env"], a.b.c.
const DRIFT_CHANGE_RE = /^\s*([+~-])\s+((?:[A-Za-z0-9_]+(?:\[[^\]]*\])?|\.[A-Za-z0-9_.[\]"']+)+)\s*=\s*(.*)$/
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

export function parseDriftDetails(output: string): DriftDetails {
  const resources: DriftResource[] = []
  let current: DriftResource | null = null
  let planLine: string | undefined
  let partial = false
  // Brace depth inside the current resource block: attributes are only collected
  // while depth > 0, and a line closing back to depth 0 ends the block. Nested
  // blocks (ingress { … }, tags { … }) keep depth above zero so their closing
  // braces do not prematurely end parsing.
  let depth = 0
  for (const raw of stripAnsi(output).split('\n')) {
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
      resources.push(current)
      continue
    }
    const trimmed = raw.trim()
    // Section boundaries reset the active resource: everything after them belongs
    // to no resource, so output changes can never be attached to one.
    if (OUTPUT_SECTION_RE.test(trimmed)) {
      current = null
      depth = 0
      continue
    }
    if (planLine === undefined && PLAN_LINE_RE.test(trimmed)) {
      planLine = trimmed
      current = null
      depth = 0
      continue
    }
    if (current === null) continue
    // A line that closes the resource block ends attribute collection. Counting
    // first keeps nested closers (depth stays > 0) inside the same resource;
    // lines that only open blocks keep depth growing so their contents parse.
    const opens = (raw.match(/\{/g) ?? []).length
    const closes = (raw.match(/\}/g) ?? []).length
    if (closes > 0 && depth + opens - closes <= 0 && depth > 0) {
      current = null
      depth = 0
      continue
    }
    depth = Math.max(0, depth + opens - closes)
    const change = DRIFT_CHANGE_RE.exec(raw)
    if (change === null) {
      // An op-prefixed line we cannot read is a construct this parser does not
      // support: flag the breakdown as partial rather than dropping it silently.
      if (/^\s*[+~-]\s/.test(raw) && !RESOURCE_DECL_RE.test(raw)) partial = true
      continue
    }
    if (RESOURCE_DECL_RE.test(raw)) continue
    const value = change[3].trim()
    const arrow = arrowIndexOutsideQuotes(value)
    current.changes.push(
      arrow === -1
        ? { op: change[1] as DriftChange['op'], attr: change[2], to: value }
        : { op: change[1] as DriftChange['op'], attr: change[2], from: value.slice(0, arrow), to: value.slice(arrow + 4) },
    )
  }
  return partial ? { resources, planLine, partial: true } : { resources, planLine }
}
