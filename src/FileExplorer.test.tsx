import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import FileExplorer from './FileExplorer'

// Mock the API module
vi.mock('./api', () => ({
  listDir: vi.fn(),
  getGitStatus: vi.fn(),
  listRoots: vi.fn(),
  openFolder: vi.fn(),
  removeRoot: vi.fn(),
  renameEntry: vi.fn(),
  deleteEntry: vi.fn(),
  createEntry: vi.fn(),
  searchFiles: vi.fn(),
  replaceInFile: vi.fn()
}))

import { createEntry, listDir, getGitStatus, listRoots, searchFiles, replaceInFile } from './api'

describe('FileExplorer Component', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(listDir as any).mockResolvedValue([])
    ;(getGitStatus as any).mockResolvedValue({ isRepo: false, entries: [] })
    ;(listRoots as any).mockResolvedValue({ roots: ['/home/user'], removableRoots: [] })
  })

  it('should render with default root path', () => {
    render(<FileExplorer onSelectFile={vi.fn()} />)
    expect(screen.getByText(/Root:/)).toBeInTheDocument()
  })

  it('starts in the first allowed root reported by the server', async () => {
    ;(listRoots as any).mockResolvedValue({ roots: ['/srv/base', '/srv/extra'], removableRoots: ['/srv/extra'] })

    render(<FileExplorer onSelectFile={vi.fn()} />)

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/srv/base'))
    expect(screen.getByText('Root: /srv/base')).toBeInTheDocument()
    expect(listDir).toHaveBeenCalledTimes(1)
  })

  it('keeps a root requested by the parent instead of the server default', async () => {
    ;(listRoots as any).mockResolvedValue({ roots: ['/srv/base'], removableRoots: [] })

    render(<FileExplorer onSelectFile={vi.fn()} requestedRoot="/srv/project" />)

    await waitFor(() => expect(screen.getByText('Root: /srv/project')).toBeInTheDocument())
    await waitFor(() => expect(listRoots).toHaveBeenCalled())
    expect(listDir).not.toHaveBeenCalledWith('/srv/base')
  })

  it('shows an error when the allowed roots cannot be loaded', async () => {
    ;(listRoots as any).mockRejectedValue(new Error('API unreachable'))

    render(<FileExplorer onSelectFile={vi.fn()} />)

    await waitFor(() => expect(screen.getByText(/API unreachable/)).toBeInTheDocument())
    expect(listDir).not.toHaveBeenCalled()
  })

  it('should show loading state initially', async () => {
    ;(listDir as any).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([]), 100)))
    render(<FileExplorer onSelectFile={vi.fn()} />)
    expect(screen.getByText(/Loading…/)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText(/Loading…/)).not.toBeInTheDocument())
  })

  it('should display directory entries', async () => {
    const entries = [
      { name: 'src', path: '/root/src', isDirectory: true },
      { name: 'package.json', path: '/root/package.json', isDirectory: false }
    ]
    ;(listDir as any).mockResolvedValue(entries)

    render(<FileExplorer onSelectFile={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument()
      expect(screen.getByText('package.json')).toBeInTheDocument()
    })
  })

  it('should call onSelectFile when a file is clicked', async () => {
    const entries = [{ name: 'file.txt', path: '/root/file.txt', isDirectory: false }]
    ;(listDir as any).mockResolvedValue(entries)
    const onSelectFile = vi.fn()

    render(<FileExplorer onSelectFile={onSelectFile} />)

    await waitFor(() => {
      fireEvent.click(screen.getByText('file.txt'))
    })

    expect(onSelectFile).toHaveBeenCalledWith('/root/file.txt')
  })

  it('should expand folder when clicked', async () => {
    const entries = [{ name: 'folder', path: '/root/folder', isDirectory: true }]
    ;(listDir as any)
      .mockResolvedValueOnce(entries) // root listing
      .mockResolvedValueOnce([{ name: 'inner.txt', path: '/root/folder/inner.txt', isDirectory: false }]) // folder contents

    render(<FileExplorer onSelectFile={vi.fn()} />)

    await waitFor(() => {
      fireEvent.click(screen.getByText('folder'))
    })

    await waitFor(() => {
      expect(screen.getByText('inner.txt')).toBeInTheDocument()
    })
  })

  it('should show search input', () => {
    render(<FileExplorer onSelectFile={vi.fn()} />)
    const searchInput = screen.getByPlaceholderText(/Search files and contents/)
    expect(searchInput).toBeInTheDocument()
  })

  it('should display recent files when provided', async () => {
    ;(listDir as any).mockResolvedValue([])
    render(<FileExplorer onSelectFile={vi.fn()} recentFiles={['/root/recent.txt']} />)

    await waitFor(() => {
      expect(screen.getByText(/Recent/)).toBeInTheDocument()
    })
  })

  it('should show error state when loading fails', async () => {
    ;(listDir as any).mockRejectedValue(new Error('Network error'))

    render(<FileExplorer onSelectFile={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText(/Network error/)).toBeInTheDocument()
    })
  })

  it('keeps a failed file visible in the replace summary', async () => {
    ;(searchFiles as any).mockResolvedValue([
      { name: 'a.txt', path: '/root/a.txt', isDirectory: false, mtimeMs: 1, matches: [{ line: 1, text: 'foo' }] },
      { name: 'b.txt', path: '/root/b.txt', isDirectory: false, mtimeMs: 2, matches: [{ line: 3, text: 'foo' }] }
    ])
    ;(replaceInFile as any)
      .mockResolvedValueOnce({ replaced: 1, path: '/root/a.txt', mtimeMs: 1 })
      .mockRejectedValueOnce(new Error('Content too large (limit 1024 KB)'))

    render(<FileExplorer onSelectFile={vi.fn()} />)
    fireEvent.change(screen.getByPlaceholderText(/Search files and contents/), { target: { value: 'foo' } })

    const button = await screen.findByRole('button', { name: 'Replace in 2' })
    fireEvent.click(button)

    await waitFor(() => {
      expect(screen.getByText('Replaced 1 occurrence in 1/2 file(s) — 1 failed')).toBeInTheDocument()
    })
  })

  describe('creating entries inside folders', () => {
    const folderEntries = [
      { name: 'src', path: '/root/src', isDirectory: true },
      { name: 'readme.md', path: '/root/readme.md', isDirectory: false }
    ]

    beforeEach(() => {
      ;(listDir as any).mockResolvedValue(folderEntries)
      ;(createEntry as any).mockResolvedValue({})
    })

    it('shows create actions on folder rows but not file rows', async () => {
      render(<FileExplorer onSelectFile={vi.fn()} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      expect(screen.getByTitle('New file in src')).toBeInTheDocument()
      expect(screen.getByTitle('New folder in src')).toBeInTheDocument()

      const fileRow = screen.getByText('readme.md').closest('.file')!
      expect(fileRow.querySelectorAll('button[title^="New "]')).toHaveLength(0)
    })

    it('creates a new file via the inline input (Enter commits)', async () => {
      render(<FileExplorer onSelectFile={vi.fn()} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      fireEvent.click(screen.getByTitle('New file in src'))

      const input = await screen.findByPlaceholderText('New file in src')
      fireEvent.change(input, { target: { value: 'hello.txt' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => expect(createEntry).toHaveBeenCalledWith('/root/src/hello.txt', 'file'))
    })

    it('creates a new subfolder via the inline input', async () => {
      render(<FileExplorer onSelectFile={vi.fn()} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      fireEvent.click(screen.getByTitle('New folder in src'))

      const input = await screen.findByPlaceholderText('New folder in src')
      fireEvent.change(input, { target: { value: 'sub' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => expect(createEntry).toHaveBeenCalledWith('/root/src/sub', 'directory'))
    })

    it('cancels creation with Escape without calling the API', async () => {
      render(<FileExplorer onSelectFile={vi.fn()} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      fireEvent.click(screen.getByTitle('New file in src'))

      const input = await screen.findByPlaceholderText('New file in src')
      fireEvent.change(input, { target: { value: 'dropped.txt' } })
      fireEvent.keyDown(input, { key: 'Escape' })

      expect(createEntry).not.toHaveBeenCalled()
      expect(screen.queryByPlaceholderText('New file in src')).not.toBeInTheDocument()
    })

    it('shows the create error when the API rejects the name', async () => {
      ;(createEntry as any).mockRejectedValue(new Error('Name already exists'))
      render(<FileExplorer onSelectFile={vi.fn()} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      fireEvent.click(screen.getByTitle('New file in src'))

      const input = await screen.findByPlaceholderText('New file in src')
      fireEvent.change(input, { target: { value: 'readme.md' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => expect(screen.getByText('Name already exists')).toBeInTheDocument())
    })

    it('no longer renders the top-level + File / + Folder buttons', () => {
      render(<FileExplorer onSelectFile={vi.fn()} />)

      expect(screen.queryByRole('button', { name: '+ File' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '+ Folder' })).not.toBeInTheDocument()
    })

    it('reports the refreshed git status up after creating a file', async () => {
      let statusCalls = 0
      ;(getGitStatus as any).mockImplementation(async () => {
        statusCalls++
        return statusCalls === 1
          ? { isRepo: true, entries: [] }
          : { isRepo: true, entries: [{ index: '?', worktree: '?', path: 'src/new.txt' }] }
      })
      const onGitContext = vi.fn()

      render(<FileExplorer onSelectFile={vi.fn()} onGitContext={onGitContext} />)

      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())
      fireEvent.click(screen.getByTitle('New file in src'))
      const input = await screen.findByPlaceholderText('New file in src')
      fireEvent.change(input, { target: { value: 'new.txt' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => expect(createEntry).toHaveBeenCalledWith('/root/src/new.txt', 'file'))
      // The tree refresh re-fetches git status and reports it up for the Git sidebar.
      await waitFor(() => {
        const statuses: Array<{ entries?: Array<{ path: string }> } | null | undefined> = onGitContext.mock.calls.map(c => c[1])
        const reported = statuses.some(s => s?.entries?.some(e => e.path === 'src/new.txt') ?? false)
        expect(reported).toBe(true)
      })
    })
  })

  it('offers a refresh button that bumps the shared tree/git counter', () => {
    const onRefresh = vi.fn()
    render(<FileExplorer onSelectFile={vi.fn()} onRefresh={onRefresh} />)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh working tree and git status' }))

    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
