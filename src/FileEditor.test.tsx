import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import FileEditor from './FileEditor'

// jsdom has no ResizeObserver; the wrap-mode gutter measures through it.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub)

const baseProps = {
  filePath: 'main.tf',
  onChange: vi.fn(),
  findOpen: false,
  onFindRequest: vi.fn(),
  onFindToggle: vi.fn(),
  onFindClose: vi.fn()
}

describe('FileEditor line-number gutter', () => {
  it('shows one number per logical line when wrap is off', () => {
    const { container } = render(<FileEditor value={'a\nb\nc'} {...baseProps} />)

    const gutter = container.querySelector('.editor-gutter')!
    expect(gutter).not.toBeNull()
    expect(gutter.textContent).toBe('1\n2\n3')
    expect(container.querySelectorAll('.gutter-row')).toHaveLength(0)
  })

  it('keeps the gutter visible with one number per logical line when wrap is on', () => {
    const value = 'resource "a" "b" {}\nshort\n'
    const { container } = render(<FileEditor value={value} {...baseProps} wrap />)

    const gutter = container.querySelector('.editor-gutter')!
    expect(gutter).not.toBeNull()
    expect(gutter.classList.contains('editor-gutter-wrap')).toBe(true)

    // One row per logical line, including the empty trailing one from the final newline.
    const rows = container.querySelectorAll('.gutter-row')
    expect(rows.length).toBe(3)
    expect(rows[0].querySelector('.gutter-num')!.textContent).toBe('1')
    expect(rows[2].querySelector('.gutter-num')!.textContent).toBe('3')

    // Each row carries a hidden ghost copy of its line so the row height matches
    // that line's wrapped visual rows in the textarea.
    const ghosts = container.querySelectorAll('.gutter-ghost')
    expect(ghosts.length).toBe(3)
    expect(ghosts[0].textContent).toBe('resource "a" "b" {}')

    // The gutter keeps its width instead of collapsing to 0 while wrapping.
    const shell = container.querySelector<HTMLElement>('.editor-shell')!
    expect(shell.style.getPropertyValue('--gutter-w')).not.toBe('0px')
  })
})
