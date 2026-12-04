import { describe, expect, it } from 'vitest'
import type { TfCostResult } from './api'
import { costFailureDetail, costNeedsApiKey, driftOutcome, parseDriftDetails } from './tfStatus'

function cost(partial: Partial<TfCostResult>): TfCostResult {
  return {
    exitCode: 1,
    timedOut: false,
    currencySymbol: '$',
    totalMonthlyCost: null,
    resources: [],
    errors: [],
    warnings: [],
    ...partial
  }
}

describe('driftOutcome', () => {
  it('maps a clean plan to ok without a message', () => {
    expect(driftOutcome({ drifted: false, timedOut: false, exitCode: 0, output: '' })).toEqual({ status: 'ok' })
  })

  it('maps changes to drifted', () => {
    expect(driftOutcome({ drifted: true, timedOut: false, exitCode: 2, output: '' }).status).toBe('drifted')
  })

  it('reports a timeout as an error', () => {
    expect(driftOutcome({ drifted: null, timedOut: true, exitCode: null, output: '' })).toEqual({
      status: 'error',
      message: 'timed out'
    })
  })

  it('explains the missing-configuration case instead of a bare exit code', () => {
    const out = driftOutcome({
      drifted: null,
      timedOut: false,
      exitCode: 1,
      output: 'Error: No configuration files\nPlan requires configuration to be present.'
    })
    expect(out).toEqual({ status: 'error', message: 'no Terraform configuration in this folder yet' })
  })

  it('falls back to the exit code for other failures', () => {
    const out = driftOutcome({ drifted: null, timedOut: false, exitCode: 1, output: 'Error: something else' })
    expect(out).toEqual({ status: 'error', message: 'plan exited with code 1' })
  })

  it('uses ? when the exit code is unknown', () => {
    const out = driftOutcome({ drifted: null, timedOut: false, exitCode: null, output: '' })
    expect(out.message).toBe('plan exited with code ?')
  })
})

describe('costFailureDetail', () => {
  it('is empty when the estimate parsed fine', () => {
    expect(costFailureDetail(cost({ totalMonthlyCost: 12.5 }))).toBe('')
  })

  it('folds JSON error notes into the detail', () => {
    const d = costFailureDetail(cost({ errors: ['Could not price aws_instance.x'] }))
    expect(d).toContain('Could not price aws_instance.x')
  })

  it('falls back to the raw output when there are no notes', () => {
    const d = costFailureDetail(cost({ output: 'Error: INFRACOST_API_KEY is not set' }))
    expect(d).toBe('Error: INFRACOST_API_KEY is not set')
  })

  it('strips ANSI color codes from the raw output', () => {
    const d = costFailureDetail(cost({ output: '\u001b[91mError:\u001b[0m bad thing' }))
    expect(d).toBe('Error: bad thing')
  })

  it('caps very long details', () => {
    const d = costFailureDetail(cost({ output: 'x'.repeat(5000) }))
    expect(d.length).toBeLessThanOrEqual(1201)
    expect(d.endsWith('…')).toBe(true)
  })

  it('is empty when there is nothing to show', () => {
    expect(costFailureDetail(cost({}))).toBe('')
  })
})

describe('costNeedsApiKey', () => {
  it('detects the missing API key in raw output', () => {
    expect(costNeedsApiKey(cost({ output: 'Error: INFRACOST_API_KEY is not set but is required' }))).toBe(true)
  })

  it('detects the missing API key in JSON notes', () => {
    expect(costNeedsApiKey(cost({ errors: ['INFRACOST_API_KEY must be configured'] }))).toBe(true)
  })

  it('is false for other failures and successful estimates', () => {
    expect(costNeedsApiKey(cost({ output: 'Error: something else' }))).toBe(false)
    expect(costNeedsApiKey(cost({ totalMonthlyCost: 0, output: 'INFRACOST_API_KEY whatever' }))).toBe(false)
  })
})

describe('parseDriftDetails', () => {
  const ESC = '\u001b'

  it('returns empty results for output without resources', () => {
    expect(parseDriftDetails('')).toEqual({ resources: [] })
    expect(parseDriftDetails('No changes! Your configuration represents infrastructure.')).toEqual({ resources: [] })
  })

  it('parses a full plan with create, in-place update, replace and destroy', () => {
    const output = [
      'Terraform will perform the following actions:',
      '',
      '  # aws_instance.web will be created',
      `  ${ESC}[32m+${ESC}[0m resource "aws_instance" "web" {`,
      `      ${ESC}[32m+${ESC}[0m ami                          = "ami-0abc123"`,
      `      ${ESC}[32m+${ESC}[0m instance_type                = "t2.micro"`,
      '    }',
      '',
      '  # aws_s3_bucket.logs will be updated in-place',
      `  ${ESC}[33m~${ESC}[0m resource "aws_s3_bucket" "logs" {`,
        `      ${ESC}[33m~${ESC}[0m versioning                 = empty -> list`,
      '    }',
      '',
      '  # aws_iam_role.old must be replaced',
      `  ${ESC}[31m-${ESC}[0m/${ESC}[32m+${ESC}[0m resource "aws_iam_role" "old" {`,
        `      ${ESC}[33m~${ESC}[0m max_session_duration   = 3600 -> (known after apply)`,
      '    }',
      '',
      '  # null_resource.gone will be destroyed',
      `  ${ESC}[31m-${ESC}[0m resource "null_resource" "gone" {`,
      '    }',
      '',
      'Plan: 1 to add, 1 to change, 2 to destroy.',
    ].join('\n')

    const parsed = parseDriftDetails(output)
    expect(parsed.planLine).toBe('Plan: 1 to add, 1 to change, 2 to destroy.')
    expect(parsed.resources).toEqual([
      {
        address: 'aws_instance.web',
        action: 'add',
        changes: [
          { op: '+', attr: 'ami', to: '"ami-0abc123"' },
          { op: '+', attr: 'instance_type', to: '"t2.micro"' },
        ],
      },
      {
        address: 'aws_s3_bucket.logs',
        action: 'update',
        changes: [{ op: '~', attr: 'versioning', from: 'empty', to: 'list' }],
      },
      {
        address: 'aws_iam_role.old',
        action: 'replace',
        changes: [{ op: '~', attr: 'max_session_duration', from: '3600', to: '(known after apply)' }],
      },
      { address: 'null_resource.gone', action: 'destroy', changes: [] },
    ])
  })

  it('ignores the resource declaration line and unchanged context lines', () => {
    const output = [
      '  # aws_instance.web will be created',
      '  + resource "aws_instance" "web" {',
      '        tags           = {}',
      '      + ami = "ami-1"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(1)
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
  })

  it('keeps values containing "=" and splits on the first arrow only', () => {
    const output = ['  # aws_db_instance.db will be updated in-place', '      ~ options = "a=b" -> "c=d"'].join('\n')
    expect(parseDriftDetails(output).resources[0].changes).toEqual([
      { op: '~', attr: 'options', from: '"a=b"', to: '"c=d"' },
    ])
  })

  it('strips ANSI codes so colored plans parse identically', () => {
    const plain = ['  # null_resource.x will be created', '      + input = "y"'].join('\n')
    const colored = [
      `  ${ESC}[32m#${ESC}[0m null_resource.x will be created`,
      `      ${ESC}[32m+${ESC}[0m input = "y"`,
    ].join('\n')
    expect(parseDriftDetails(colored)).toEqual(parseDriftDetails(plain))
  })
})
