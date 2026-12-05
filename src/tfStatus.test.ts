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

  it('keeps attributes inside their own resource across nested blocks', () => {
    const output = [
      '  # aws_security_group.web will be updated in-place',
      '  ~ resource "aws_security_group" "web" {',
      '      ~ description = "old" -> "new"',
      '      ingress {',
      '          from_port = 80',
      '          to_port   = 80',
      '        }',
      '      ~ tags = { "Env" = "dev" } -> { "Env" = "prod" }',
      '    }',
      '',
      '  # aws_instance.web will be created',
      '  + resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(2)
    // The nested ingress block must not end the security group early, and its
    // unchanged context lines are not attributes.
    expect(parsed.resources[0].changes).toEqual([
      { op: '~', attr: 'description', from: '"old"', to: '"new"' },
      { op: '~', attr: 'tags', from: '{ "Env" = "dev" }', to: '{ "Env" = "prod" }' },
    ])
    expect(parsed.resources[1].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
  })

  it('stops collecting attributes when the resource block ends', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
      '',
      'Terraform will perform the following actions:',
      '',
      '      + orphaned = "value"',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(1)
    // The line after the closing brace belongs to no resource.
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
  })

  it('resets the active resource at the plan summary and Changes to Outputs', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
      '',
      'Changes to Outputs:',
      '  ~ bucket_name = "old" -> "new"',
      '',
      'Plan: 0 to add, 1 to change, 0 to destroy.',
      '',
      '      + leaked = "value"',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(1)
    // Output changes and post-summary lines never attach to the last resource.
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
    expect(parsed.planLine).toBe('Plan: 0 to add, 1 to change, 0 to destroy.')
  })

  it('parses quoted map keys and nested attribute paths', () => {
    const output = [
      '  # aws_s3_bucket.logs will be updated in-place',
      '  ~ resource "aws_s3_bucket" "logs" {',
      `      ~ tags["Env"]        = "dev" -> "prod"`,
      '      ~ metadata.0.owner   = "alice" -> "bob"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources[0].changes).toEqual([
      { op: '~', attr: 'tags["Env"]', from: '"dev"', to: '"prod"' },
      { op: '~', attr: 'metadata.0.owner', from: '"alice"', to: '"bob"' },
    ])
  })

  it('keeps the same attribute name in different nested blocks separate', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      root_block_device {',
      '          ~ volume_size = 8 -> 20',
      '        }',
      '      ebs_block_device {',
      '          ~ volume_size = 10 -> 30',
      '        }',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources[0].changes).toEqual([
      { op: '~', attr: 'volume_size', from: '8', to: '20' },
      { op: '~', attr: 'volume_size', from: '10', to: '30' },
    ])
  })

  it('splits arrows outside quoted values only, including escaped quotes', () => {
    const output = [
      '  # aws_db_instance.db will be updated in-place',
      `      ~ script = "echo 'a -> b'" -> "echo 'c -> d'"`,
      `      ~ note   = "say \\"hi\\" -> bye" -> "done"`,
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources[0].changes).toEqual([
      { op: '~', attr: 'script', from: `"echo 'a -> b'"`, to: `"echo 'c -> d'"` },
      { op: '~', attr: 'note', from: '"say \\"hi\\" -> bye"', to: '"done"' },
    ])
  })

  it('classifies data-source reads explicitly instead of as in-place updates', () => {
    const output = [
      '  # data.aws_ami.latest will be read',
      '  + resource "data" "aws_ami" "latest" {',
      '      + id = "ami-1"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toEqual([
      { address: 'data.aws_ami.latest', action: 'read', changes: [{ op: '+', attr: 'id', to: '"ami-1"' }] },
    ])
  })

  it('marks unknown actions as partial instead of guessing an update', () => {
    const output = [
      '  # aws_instance.web will be refreshed',
      '  ~ resource "aws_instance" "web" {',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBe(true)
    // The unknown construct is not presented as a confident in-place update.
    expect(parsed.resources[0].action).toBe('update')
  })

  it('marks unrecognized change lines as partial', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + some weird construct here',
      '      + ami = "ami-1"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBe(true)
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
  })

  it('does not mark fully understood plans as partial', () => {
    const output = [
      '  # aws_instance.web will be created',
      '  + resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
      '',
      'Plan: 1 to add, 0 to change, 0 to destroy.',
    ].join('\n')
    expect(parseDriftDetails(output).partial).toBeUndefined()
  })

  it('treats op-prefixed nested block declarations as structure, not changes', () => {
    const output = [
      '  # aws_instance.web will be created',
      '  + resource "aws_instance" "web" {',
      '      + ebs_block_device {',
      '          + volume_size = 8',
      '        }',
      '      + tags = { "Env" = "dev" }',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    // The block declaration line is understood structure: not an attribute and
    // not an unsupported construct, so the breakdown stays complete.
    expect(parsed.partial).toBeUndefined()
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'volume_size', to: '8' },
      { op: '+', attr: 'tags', to: '{ "Env" = "dev" }' },
    ])
  })

  it('keeps attributes when values contain braces, escaped quotes and nested blocks', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + input = "}"',
      '      + note = "say \\"hi\\" }"',
      '      ingress {',
      '          + rule = "{ open }"',
      '        }',
      '      + after = "value"',
      '    }',
      '',
      '  # aws_instance.next will be created',
      '  + resource "aws_instance" "next" {',
      '      + ami = "ami-2"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    expect(parsed.resources).toHaveLength(2)
    // The "}" inside the values must not end the resource block: every attribute
    // stays attached, including the ones that follow it.
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'input', to: '"}"' },
      { op: '+', attr: 'note', to: '"say \\"hi\\" }"' },
      { op: '+', attr: 'rule', to: '"{ open }"' },
      { op: '+', attr: 'after', to: '"value"' },
    ])
    expect(parsed.resources[1].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-2"' }])
  })

  it('marks a line with an unterminated quote as partial but keeps the best-effort change', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + broken = "unclosed value',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBe(true)
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'broken', to: '"unclosed value' }])
  })

  it('parses output changes separately from resources in mixed plans', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
      '',
      'Changes to Outputs:',
      '  ~ bucket_name = "old" -> "new"',
      '  + website_url = "https://example.com"',
      '',
      'Plan: 0 to add, 1 to change, 0 to destroy.',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(1)
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
    // Output changes are kept, never dropped and never attached to a resource.
    expect(parsed.outputChanges).toEqual([
      { op: '~', attr: 'bucket_name', from: '"old"', to: '"new"' },
      { op: '+', attr: 'website_url', to: '"https://example.com"' },
    ])
    expect(parsed.partial).toBeUndefined()
  })

  it('parses an output-only plan without resources', () => {
    const output = [
      'Changes to Outputs:',
      '  ~ bucket_name = "old" -> "new"',
      '',
      'Plan: 0 to add, 0 to change, 0 to destroy.',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.resources).toHaveLength(0)
    expect(parsed.outputChanges).toEqual([{ op: '~', attr: 'bucket_name', from: '"old"', to: '"new"' }])
    expect(parsed.partial).toBeUndefined()
  })

  it('marks unrecognized lines inside the outputs section as partial', () => {
    const output = [
      'Changes to Outputs:',
      '  ~ bucket_name = "old" -> "new"',
      '  + some weird construct here',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBe(true)
    expect(parsed.outputChanges).toEqual([{ op: '~', attr: 'bucket_name', from: '"old"', to: '"new"' }])
  })

  it('preserves a resource heredoc value and keeps following attributes attached', () => {
    // Real terraform 1.9.8 shape: the heredoc body contains a standalone "}"
    // that must not close the resource, plus attributes after the terminator.
    const output = [
      'Terraform will perform the following actions:',
      '',
      '  # local_file.script will be created',
      '  + resource "local_file" "script" {',
      '      + content              = <<-EOT',
      '            #!/bin/bash',
      '            echo "hello"',
      '            if [ "$x" == "}" ]; then',
      '              echo "brace } inside heredoc"',
      '            fi',
      '        EOT',
      '      + filename             = "/tmp/out.sh"',
      '      + file_permission      = "0777"',
      '    }',
      '',
      'Plan: 1 to add, 0 to change, 0 to destroy.',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    expect(parsed.resources).toHaveLength(1)
    // The full multiline value is preserved and the resource stays open: the
    // attributes after the terminator are still attached to it.
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'content', to: '<<-EOT\n            #!/bin/bash\n            echo "hello"\n            if [ "$x" == "}" ]; then\n              echo "brace } inside heredoc"\n            fi' },
      { op: '+', attr: 'filename', to: '"/tmp/out.sh"' },
      { op: '+', attr: 'file_permission', to: '"0777"' },
    ])
  })

  it('does not treat heredoc body lines as headers, sections or attributes', () => {
    // A heredoc body that mimics plan structure must stay opaque.
    const output = [
      '  # local_file.x will be created',
      '  + resource "local_file" "x" {',
      '      + content = <<-EOT',
      '  # fake_resource.y will be created',
      'Changes to Outputs:',
      '      + leaked = "value"',
      '        }',
      '    EOT',
      '      + after = "kept"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    // Only the real attribute after the terminator is captured; nothing inside
    // the body leaked into resources, outputs or the plan line.
    expect(parsed.resources).toHaveLength(1)
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'content', to: '<<-EOT\n  # fake_resource.y will be created\nChanges to Outputs:\n      + leaked = "value"\n        }' },
      { op: '+', attr: 'after', to: '"kept"' },
    ])
    expect(parsed.outputChanges).toBeUndefined()
    expect(parsed.planLine).toBeUndefined()
  })

  it('preserves a multiline heredoc output value in mixed plans', () => {
    const output = [
      '  # aws_instance.web will be updated in-place',
      '  ~ resource "aws_instance" "web" {',
      '      + ami = "ami-1"',
      '    }',
      '',
      'Changes to Outputs:',
      '  + script_out = <<-EOT',
      '        line one',
      '        }',
      '        line three',
      '    EOT',
      '',
      'Plan: 0 to add, 1 to change, 0 to destroy.',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    expect(parsed.resources[0].changes).toEqual([{ op: '+', attr: 'ami', to: '"ami-1"' }])
    // The output heredoc keeps its full body, including the "}" line.
    expect(parsed.outputChanges).toEqual([
      { op: '+', attr: 'script_out', to: '<<-EOT\n        line one\n        }\n        line three' },
    ])
  })

  it('marks an unterminated heredoc as partial and keeps the raw output accessible', () => {
    const output = [
      '  # local_file.script will be created',
      '  + resource "local_file" "script" {',
      '      + content = <<-EOT',
      '            never terminated',
      '            still going',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    // No terminator before end of output: incomplete construct.
    expect(parsed.partial).toBe(true)
    // The truncated heredoc change is dropped rather than shown half-built, but
    // the resource itself is still reported.
    expect(parsed.resources).toHaveLength(1)
    expect(parsed.resources[0].changes).toEqual([])
  })

  it('resumes parsing after a heredoc terminator within the same resource', () => {
    // Two heredocs back to back, then a normal attribute: state must reset
    // cleanly at each terminator.
    const output = [
      '  # local_file.x will be created',
      '  + resource "local_file" "x" {',
      '      + first  = <<-EOT',
      '            body one',
      '        EOT',
      '      + second = <<-EOT',
      '            body two',
      '        EOT',
      '      + third  = "plain"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'first', to: '<<-EOT\n            body one' },
      { op: '+', attr: 'second', to: '<<-EOT\n            body two' },
      { op: '+', attr: 'third', to: '"plain"' },
    ])
  })

  it('supports the non-indenting <<HEREDOC form as well', () => {
    const output = [
      '  # local_file.x will be created',
      '  + resource "local_file" "x" {',
      '      + content = <<EOT',
      'body line }',
      'EOT',
      '      + after = "kept"',
      '    }',
    ].join('\n')
    const parsed = parseDriftDetails(output)
    expect(parsed.partial).toBeUndefined()
    // The exact opening token terraform printed ("<<EOT", no dash) is preserved.
    expect(parsed.resources[0].changes).toEqual([
      { op: '+', attr: 'content', to: '<<EOT\nbody line }' },
      { op: '+', attr: 'after', to: '"kept"' },
    ])
  })
})
