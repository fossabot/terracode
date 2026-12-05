// Performance regression guard for the drift-plan parser (src/tfStatus.ts).
//
// The attribute matcher used to be a regex with nested quantifiers; on a line
// without "=" — a block declaration such as "+ capacity_reservation_specification {"
// — it backtracked exponentially and parsing froze the interface for seconds.
// This spec bundles the real parser with esbuild and runs it in a CHILD process
// with a hard timeout, so even a reintroduced blowup fails fast instead of
// hanging the test suite (a sync regex cannot be interrupted in-process).
//
// The file is excluded from tsconfig.app.json: the browser app's type program
// intentionally does not include @types/node, while this spec needs it.

// @vitest-environment node
// (esbuild's UTF-8 codec invariant fails under jsdom's TextEncoder shim; the
// node environment provides the real one.)

import { buildSync } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// A realistic created-resource plan around the block declaration that used to
// blow up the parser, plus an outputs section so the isolated run doubles as a
// correctness regression test.
const PLAN = [
  'Terraform will perform the following actions:',
  '',
  '  # aws_instance.web will be created',
  '  + resource "aws_instance" "web" {',
  '      + ami                          = "ami-0abc1234567890abcdef"',
  '      + instance_type                = "t2.micro"',
  '      + capacity_reservation_specification {',
  '          + target_capacity              = 100',
  '          + reservation_strategy         = "none"',
  '        }',
  '    }',
  '',
  'Changes to Outputs:',
  '  ~ bucket_name = "old" -> "new"',
  '',
  'Plan: 1 to add, 0 to change, 0 to destroy.',
].join('\n')

describe('parseDriftDetails performance', () => {
  it('parses long block declarations in linear time (isolated process)', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url))
    const dir = mkdtempSync(join(tmpdir(), 'tfstatus-perf-'))
    try {
      const bundlePath = join(dir, 'perf.mjs')
      buildSync({
        stdin: {
          contents: `
import { parseDriftDetails } from './tfStatus.ts'

const plan = ${JSON.stringify(PLAN)}

const t0 = performance.now()
const parsed = parseDriftDetails(plan)
const ms = performance.now() - t0

// Correctness is verified here too, so the isolated run also guards the parse
// result for the block declaration that used to hang the parser.
const ok =
  parsed.resources.length === 1 &&
  parsed.resources[0].address === 'aws_instance.web' &&
  parsed.resources[0].changes.length === 4 &&
  (parsed.outputChanges?.length ?? 0) === 1 &&
  parsed.partial === undefined

console.log(JSON.stringify({ ms, ok }))
if (!ok) process.exit(2)
`,
          resolveDir: srcDir,
          loader: 'ts',
          sourcefile: 'perf-harness.ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node18',
        outfile: bundlePath,
        logLevel: 'silent',
      })
      // Hard timeout: if a regression makes parsing hang again, the child is
      // killed and this test fails instead of blocking the whole suite.
      const stdout = execFileSync(process.execPath, [bundlePath], { encoding: 'utf8', timeout: 20_000 })
      const result = JSON.parse(stdout) as { ms: number; ok: boolean }
      expect(result.ok).toBe(true)
      // The old regex took multiple seconds on this input; linear parsing stays
      // in milliseconds even on slow machines.
      expect(result.ms).toBeLessThan(1000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})