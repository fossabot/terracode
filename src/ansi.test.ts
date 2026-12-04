import { describe, expect, it } from 'vitest'
import { renderAnsiToHtml, stripAnsi } from './ansi'

const ESC = '\u001b'

// Render into a detached element so textContent assertions see exactly what the
// browser would display (spans collapsed to their text).
function renderedText(html: string): string {
  const el = document.createElement('div')
  el.innerHTML = html
  return el.textContent ?? ''
}

describe('stripAnsi', () => {
  it('leaves plain text untouched', () => {
    expect(stripAnsi('Plan: 1 to add, 0 to change, 0 destroy.')).toBe('Plan: 1 to add, 0 to change, 0 destroy.')
  })

  it('removes SGR color and bold codes', () => {
    expect(stripAnsi(`${ESC}[32m+${ESC}[0m resource "a" "b"`)).toBe('+ resource "a" "b"')
    expect(stripAnsi(`${ESC}[1mPlan:${ESC}[0m 1 to add`)).toBe('Plan: 1 to add')
  })

  it('removes cursor-movement CSI sequences', () => {
    expect(stripAnsi(`${ESC}[2J${ESC}[Hcleared`)).toBe('cleared')
  })

  it('removes OSC titles terminated by BEL or ST', () => {
    expect(stripAnsi(`${ESC}]0;window title\x07text`)).toBe('text')
    expect(stripAnsi(`${ESC}]2;other${ESC}\\text`)).toBe('text')
  })

  it('keeps a lone escape that has no valid follower', () => {
    expect(stripAnsi(`a${ESC}b`)).toBe(`a${ESC}b`)
  })
})

describe('renderAnsiToHtml', () => {
  it('returns empty HTML for empty input', () => {
    expect(renderAnsiToHtml('')).toBe('')
  })

  it('escapes HTML in plain text so output is never executable markup', () => {
    const html = renderAnsiToHtml('<img src=x onerror=alert(1)>&"quote"')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&amp;&quot;quote&quot;')
  })

  it('wraps colored runs in spans and leaves the rest plain', () => {
    const html = renderAnsiToHtml(`ok ${ESC}[32madded${ESC}[0m end`)
    expect(html).toBe(`ok <span class="tf-ansi-green">added</span> end`)
  })

  it('combines bold and color into a single span', () => {
    const html = renderAnsiToHtml(`${ESC}[1m${ESC}[32mSuccess!${ESC}[0m The configuration is valid.`)
    expect(html).toBe('<span class="tf-ansi-bold tf-ansi-green">Success!</span> The configuration is valid.')
  })

  it('resets styles on SGR 0 and does not leak them into later text', () => {
    const html = renderAnsiToHtml(`${ESC}[31mremoved${ESC}[0m then plain ${ESC}[32madded`)
    expect(html).toBe('<span class="tf-ansi-red">removed</span> then plain <span class="tf-ansi-green">added</span>')
  })

  it('treats a bare ESC[m as a reset so styling does not leak', () => {
    const html = renderAnsiToHtml(`${ESC}[1;32mstyled${ESC}[m plain`)
    expect(html).toBe('<span class="tf-ansi-bold tf-ansi-green">styled</span> plain')
  })

  it('applies parameters that follow a reset in the same sequence', () => {
    const html = renderAnsiToHtml(`${ESC}[31mold${ESC}[0;32mnew`)
    expect(html).toBe('<span class="tf-ansi-red">old</span><span class="tf-ansi-green">new</span>')
  })

  it('resets mid-sequence and keeps processing later parameters', () => {
    const html = renderAnsiToHtml(`${ESC}[1;31;0;32mtext`)
    expect(html).toBe('<span class="tf-ansi-green">text</span>')
  })

  it('switches colors without a reset by closing the previous span', () => {
    const html = renderAnsiToHtml(`${ESC}[31m-${ESC}[32m+ mixed`)
    expect(html).toBe('<span class="tf-ansi-red">-</span><span class="tf-ansi-green">+ mixed</span>')
  })

  it('ignores unknown SGR codes without corrupting the style state', () => {
    const html = renderAnsiToHtml(`${ESC}[4m${ESC}[38;5;196mtext${ESC}[0m`)
    expect(html).toBe('text')
  })

  it('drops non-SGR CSI sequences (cursor movement) from the display', () => {
    const html = renderAnsiToHtml(`${ESC}[2J${ESC}[Hvisible`)
    expect(html).toBe('visible')
  })

  it('drops OSC titles entirely', () => {
    expect(renderAnsiToHtml(`${ESC}]0;title\x07body`)).toBe('body')
  })

  it('drops an incomplete trailing escape sequence instead of showing garbage', () => {
    // Buffer ends mid-SGR: the final 'm' arrives in a later chunk.
    expect(renderAnsiToHtml(`abc${ESC}[3`)).toBe('abc')
    expect(renderAnsiToHtml(`${ESC}`)).toBe('')
    expect(renderAnsiToHtml(`${ESC}]0;partial`)).toBe('')
  })

  it('completes a sequence split across chunks when the buffer is re-rendered', () => {
    const part1 = `${ESC}[3` // first chunk ends inside the escape
    const part2 = '1mgreen' // second chunk completes it
    expect(renderAnsiToHtml(part1 + part2)).toBe('<span class="tf-ansi-red">green</span>')
  })

  it('preserves indentation and line breaks verbatim', () => {
    const input = `  # aws_instance.web will be created\n${ESC}[0m  ${ESC}[32m+${ESC}[0m${ESC}[0m resource "aws_instance" "web" {\n      ${ESC}[32m+${ESC}[0m ami = "x"\n    }\n`
    const html = renderAnsiToHtml(input)
    expect(renderedText(html)).toBe(stripAnsi(input))
    // Leading spaces and newlines survive the HTML round-trip (the <pre> keeps them).
    expect(renderedText(html)).toContain('  # aws_instance.web will be created\n')
    expect(renderedText(html)).toContain('\n      + ami = "x"\n    }\n')
  })

  it('renders a recorded terraform plan with per-action colors and clean text', () => {
    const input = [
      `${ESC}[1m  # aws_instance.web${ESC}[0m will be created`,
      `${ESC}[0m  ${ESC}[32m+${ESC}[0m${ESC}[0m resource "aws_instance" "web" {`,
      `      ${ESC}[32m+${ESC}[0m${ESC}[0m id = (known after apply)`,
      `    }`,
      ``,
      `${ESC}[1m  # aws_s3_bucket.logs${ESC}[0m will be updated in-place`,
      `${ESC}[0m  ${ESC}[33m~${ESC}[0m${ESC}[0m resource "aws_s3_bucket" "logs" {`,
      `    }`,
      ``,
      `${ESC}[1m  # aws_iam_role.old${ESC}[0m must be ${ESC}[1m${ESC}[31mreplaced${ESC}[0m`,
      `${ESC}[0m${ESC}[31m-${ESC}[0m/${ESC}[32m+${ESC}[0m${ESC}[0m resource "aws_iam_role" "old" {`,
      `    }`,
      ``,
      `${ESC}[1mPlan:${ESC}[0m 2 to add, 1 to change, 1 to destroy.`,
      `${ESC}[0m${ESC}[90m\n${'─'.repeat(48)}${ESC}[0m`
    ].join('\n')

    const html = renderAnsiToHtml(input)
    // The visible text is exactly the ANSI-stripped output (readable plain).
    expect(renderedText(html)).toBe(stripAnsi(input))
    // Each action type keeps its terminal color.
    expect(html).toContain('<span class="tf-ansi-green">+</span>')
    expect(html).toContain('<span class="tf-ansi-yellow">~</span>')
    // The mixed replacement indicator: red '-', literal '/', green '+'.
    expect(html).toContain('<span class="tf-ansi-red">-</span>/<span class="tf-ansi-green">+</span>')
    expect(html).toContain('<span class="tf-ansi-bold tf-ansi-red">replaced</span>')
    expect(html).toContain('<span class="tf-ansi-bold">Plan:</span> 2 to add, 1 to change, 1 to destroy.')
    // The dim separator uses the bright-black palette entry.
    expect(html).toContain('tf-ansi-bright-black')
    // No escape character survives into the markup.
    expect(html).not.toContain(ESC)
  })

  it('keeps styles from leaking between separately rendered commands', () => {
    const first = renderAnsiToHtml(`${ESC}[31merror${ESC}[0m`)
    const second = renderAnsiToHtml(`plain output of the next command`)
    expect(first).toBe('<span class="tf-ansi-red">error</span>')
    expect(second).not.toContain('tf-ansi-')
  })
})
