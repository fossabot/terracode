import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import TerraformPanel from './TerraformPanel'
import { getTfCostAvailability, getTfStateInfo, getTfVersions, getTerraformPlanJson, listTfVarFiles, runTerraform, runTerraformStream } from './api'

vi.mock('./api', async importOriginal => {
  const original = await importOriginal<typeof import('./api')>()
  return {
    ...original,
    getTfCostAvailability: vi.fn(),
    getTfStateInfo: vi.fn(),
    getTfVersions: vi.fn(),
    getTerraformPlanJson: vi.fn(),
    listTfVarFiles: vi.fn(),
    runTerraform: vi.fn(),
    runTerraformStream: vi.fn()
  }
})

describe('Terraform plan view', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getTfVersions).mockResolvedValue({ tfenvAvailable: false, installed: [], active: null })
    vi.mocked(getTfStateInfo).mockResolvedValue({ initialized: false, backend: null, localState: null })
    vi.mocked(listTfVarFiles).mockResolvedValue({ files: [] })
    vi.mocked(getTfCostAvailability).mockResolvedValue({ available: false })
    vi.mocked(getTerraformPlanJson).mockResolvedValue({ rawJson: '{"example":"dummy-sensitive-value"}' })
  })

  afterEach(() => vi.restoreAllMocks())

  it('shows text first and requests raw JSON only after confirmation', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(runTerraformStream).mockImplementation((_command, _path, handlers) => {
      queueMicrotask(() => {
        handlers.onChunk?.('Plan: 1 to add, 0 to change, 0 to destroy.')
        handlers.onDone?.({ command: 'plan', exitCode: 0, timedOut: false, summary: { add: 1, update: 0, replace: 0, destroy: 0 }, output: 'Plan: 1 to add', previewId: 'a'.repeat(32) })
      })
      return () => {}
    })
    render(<TerraformPanel dirPath="/project" logOpen />)
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    const view = await screen.findByRole('button', { name: 'View raw JSON…' })
    expect(getTerraformPlanJson).not.toHaveBeenCalled()
    fireEvent.click(view)
    expect(confirm).toHaveBeenCalled()
    await waitFor(() => expect(getTerraformPlanJson).toHaveBeenCalledWith('/project', 'a'.repeat(32)))
    expect(await screen.findByText(/dummy-sensitive-value/)).toBeInTheDocument()
    expect(screen.getByText(/Raw plan JSON can include sensitive values/)).toBeInTheDocument()
  })

  it('explains the difference between an unlocked store and an AWS login', async () => {
    vi.mocked(runTerraformStream).mockImplementation((_command, _path, handlers) => {
      queueMicrotask(() => handlers.onDone?.({ command: 'plan', exitCode: 1, timedOut: false, summary: null, output: 'Error: No valid credential sources found', previewId: null }))
      return () => {}
    })
    render(<TerraformPanel dirPath="/project" logOpen />)
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }))
    expect(await screen.findByText(/unlocking the store alone does not start a cloud session/)).toBeInTheDocument()
  })
})

describe('drift details breakdown', () => {
  // The details section only auto-opens after a drifted check when this
  // preference is on (it is read once at mount).
  const SHOW_DETAILS_KEY = 'terracode.tf-drift-show-details'

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.setItem(SHOW_DETAILS_KEY, '1')
    vi.mocked(getTfVersions).mockResolvedValue({ tfenvAvailable: false, installed: [], active: null })
    vi.mocked(getTfStateInfo).mockResolvedValue({ initialized: false, backend: null, localState: null })
    vi.mocked(listTfVarFiles).mockResolvedValue({ files: [] })
    vi.mocked(getTfCostAvailability).mockResolvedValue({ available: false })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem(SHOW_DETAILS_KEY)
  })

  function mockDriftCheck(output: string, drifted: boolean) {
    vi.mocked(runTerraform).mockResolvedValue({
      command: 'drift',
      exitCode: drifted ? 2 : 0,
      timedOut: false,
      drifted,
      summary: null,
      output
    })
  }

  async function runDriftCheck(output: string, drifted: boolean) {
    mockDriftCheck(output, drifted)
    render(<TerraformPanel dirPath="/project" />)
    fireEvent.click(screen.getByRole('button', { name: 'Drift' }))
  }

  it('shows output changes for an output-only plan and never the clean-state message', async () => {
    await runDriftCheck(
      [
        'Changes to Outputs:',
        '  ~ bucket_name = "old" -> "new"',
        '',
        'Plan: 0 to add, 0 to change, 0 to destroy.',
      ].join('\n'),
      true,
    )
    // Every output change stays accessible in the breakdown…
    expect(await screen.findByText('bucket_name')).toBeInTheDocument()
    expect(screen.getByText('"old"')).toBeInTheDocument()
    expect(screen.getByText('"new"')).toBeInTheDocument()
    // …and an output-only plan is never presented as a clean state.
    expect(screen.queryByText(/No changes detected/)).not.toBeInTheDocument()
  })

  it('keeps resource and output changes together in a mixed plan', async () => {
    await runDriftCheck(
      [
        '  # aws_instance.web will be updated in-place',
        '  ~ resource "aws_instance" "web" {',
        '      + ami = "ami-1"',
        '    }',
        '',
        'Changes to Outputs:',
        '  ~ bucket_name = "old" -> "new"',
        '',
        'Plan: 0 to add, 1 to change, 0 to destroy.',
      ].join('\n'),
      true,
    )
    // The resource breakdown is intact…
    expect(await screen.findByText('aws_instance.web')).toBeInTheDocument()
    expect(screen.getByText('ami')).toBeInTheDocument()
    // …and the output changes that follow it are kept too, not discarded.
    expect(screen.getByText('bucket_name')).toBeInTheDocument()
    expect(screen.getByText('"new"')).toBeInTheDocument()
    expect(screen.queryByText(/No changes detected/)).not.toBeInTheDocument()
  })

  it('shows the clean-state message for a clean plan', async () => {
    // Open the details with a drifted check first, then re-check cleanly: the
    // section must report the clean state instead of pretending to parse.
    await runDriftCheck(
      ['  # aws_instance.web will be updated in-place', '  ~ resource "aws_instance" "web" {', '      + ami = "ami-1"', '    }'].join('\n'),
      true,
    )
    expect(await screen.findByText('aws_instance.web')).toBeInTheDocument()
    mockDriftCheck(['No changes. Your infrastructure matches the configuration.'].join('\n'), false)
    fireEvent.click(screen.getByRole('button', { name: 'Drift' }))
    expect(await screen.findByText(/No changes detected/)).toBeInTheDocument()
  })

  it('keeps the raw output available when a drifted plan cannot be parsed at all', async () => {
    await runDriftCheck(['Something completely unexpected happened.'].join('\n'), true)
    expect(await screen.findByText(/could not be parsed from the plan output/)).toBeInTheDocument()
    const raw = screen.getByText('Raw plan output')
    expect(raw).toBeInTheDocument()
  })
})
