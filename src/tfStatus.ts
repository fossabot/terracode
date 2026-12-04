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
export type DriftResource = { address: string; action: 'add' | 'update' | 'destroy' | 'replace'; changes: DriftChange[] }
export type DriftDetails = { resources: DriftResource[]; planLine?: string }

// "  # aws_instance.web will be created" / "... must be replaced"
const DRIFT_HEADER_RE = /^\s*#\s+(.+?)\s+(?:will be|must be)\s+(.+?)\s*$/
// "      + ami = "ami-123"" / "      ~ tags = {…} -> {…}" (op char, attr, value)
const DRIFT_CHANGE_RE = /^\s*([+~-])\s+([A-Za-z0-9_]+)\s*=\s*(.*)$/
// The resource declaration line restates the address; it is not an attribute.
const RESOURCE_DECL_RE = /^\s*[+~-]\s*resource\b/
const PLAN_LINE_RE = /^Plan:\s*\d+ to add/

export function parseDriftDetails(output: string): DriftDetails {
  const resources: DriftResource[] = []
  let current: DriftResource | null = null
  let planLine: string | undefined
  for (const raw of stripAnsi(output).split('\n')) {
    const header = DRIFT_HEADER_RE.exec(raw)
    if (header !== null) {
      const phrase = header[2].toLowerCase()
      current = {
        address: header[1].trim(),
        action: phrase.includes('created')
          ? 'add'
          : phrase.includes('destroyed')
            ? 'destroy'
            : phrase.includes('replaced')
              ? 'replace'
              : 'update',
        changes: [],
      }
      resources.push(current)
      continue
    }
    const trimmed = raw.trim()
    if (planLine === undefined && PLAN_LINE_RE.test(trimmed)) {
      planLine = trimmed
      continue
    }
    if (current === null) continue
    const change = DRIFT_CHANGE_RE.exec(raw)
    if (change === null || RESOURCE_DECL_RE.test(raw)) continue
    const value = change[3].trim()
    const arrow = value.indexOf(' -> ')
    current.changes.push(
      arrow === -1
        ? { op: change[1] as DriftChange['op'], attr: change[2], to: value }
        : { op: change[1] as DriftChange['op'], attr: change[2], from: value.slice(0, arrow), to: value.slice(arrow + 4) },
    )
  }
  return { resources, planLine }
}
