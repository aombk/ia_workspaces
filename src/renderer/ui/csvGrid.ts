/**
 * A CSV/TSV file as the table it is, editable in place.
 *
 * The delicate part is writing it back. Re-serialising the whole file would
 * "tidy" quoting the author chose on purpose — `"1"` becoming `1`, a trailing
 * space losing its quotes — across thousands of rows nobody touched. So each
 * row keeps the exact line it was parsed from, and only a row you actually
 * edited is rebuilt. Everything else is handed back byte for byte.
 *
 * A row is a *record*, not a line: a quoted value may hold line breaks — a
 * chat export's message, an address — and splitting on every newline cut such
 * a record into pieces, each parsed as a row of its own with every column
 * after it shifted. Each record also keeps the line ending it had, so a CRLF
 * file goes back CRLF and its last column does not carry a stray `\r`.
 */

/** Past this, a grid is the wrong tool and the browser agrees. */
const MAX_ROWS = 5000

interface Row {
  /** The record exactly as read, used verbatim until this row is edited. */
  raw: string
  /** What ended it: `\r\n`, `\n`, or nothing for a last record without one. */
  end: string
  cells: string[]
  edited: boolean
}

export class CsvGrid {
  readonly element: HTMLDivElement
  private rows: Row[] = []
  /** Records past `MAX_ROWS`, kept verbatim so saving does not lose them. */
  private rest = ''
  private delimiter = ','
  private truncated = 0

  constructor(private readonly onChange: () => void) {
    this.element = document.createElement('div')
    this.element.className = 'csv-grid'
  }

  setDelimiter(delimiter: string): void {
    this.delimiter = delimiter
  }

  get value(): string {
    return (
      this.rows.map((row) => (row.edited ? serialise(row.cells, this.delimiter) : row.raw) + row.end).join('') +
      this.rest
    )
  }

  set value(text: string) {
    const all = records(text, this.delimiter)
    this.truncated = Math.max(0, all.length - MAX_ROWS)
    this.rows = all.slice(0, MAX_ROWS).map((r) => ({ ...r, edited: false }))
    // Before, the rows past the limit were not shown and then not saved either.
    this.rest = all
      .slice(MAX_ROWS)
      .map((r) => r.raw + r.end)
      .join('')
    this.render()
  }

  private render(): void {
    this.element.replaceChildren()
    if (!this.rows.length) return

    const width = Math.max(...this.rows.map((row) => row.cells.length))
    const table = document.createElement('table')
    table.className = 'csv-table'

    // The first row is treated as headings. Almost every CSV has them, and a
    // file that does not still reads correctly — the row is simply bold.
    const head = document.createElement('thead')
    head.appendChild(this.buildRow(this.rows[0], 0, width, true))
    table.appendChild(head)

    const body = document.createElement('tbody')
    for (let i = 1; i < this.rows.length; i++) {
      body.appendChild(this.buildRow(this.rows[i], i, width, false))
    }
    table.appendChild(body)
    this.element.appendChild(table)

    if (this.truncated) {
      const note = document.createElement('p')
      note.className = 'csv-note'
      note.textContent = `${this.truncated.toLocaleString()} further rows are not shown. Switch to Plain text to see the whole file.`
      this.element.appendChild(note)
    }
  }

  private buildRow(row: Row, index: number, width: number, heading: boolean): HTMLTableRowElement {
    const tr = document.createElement('tr')

    const gutter = document.createElement(heading ? 'th' : 'td')
    gutter.className = 'csv-gutter'
    gutter.textContent = heading ? '' : String(index)
    tr.appendChild(gutter)

    for (let column = 0; column < width; column++) {
      const cell = document.createElement(heading ? 'th' : 'td')
      cell.className = 'csv-cell'
      cell.textContent = row.cells[column] ?? ''
      cell.setAttribute('contenteditable', 'plaintext-only')
      cell.addEventListener('input', () => {
        // Short rows are padded on write, so editing past the end of a row adds
        // the columns it implies rather than silently dropping the text.
        while (row.cells.length <= column) row.cells.push('')
        row.cells[column] = cell.textContent ?? ''
        row.edited = true
        this.onChange()
      })
      // Enter in a cell means "done", not "newline inside this value".
      cell.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          cell.blur()
        }
      })
      tr.appendChild(cell)
    }
    return tr
  }
}

/**
 * A whole file into records, following RFC 4180: a quoted value may hold the
 * delimiter, doubled quotes and line breaks. A newline at the very end ends the
 * last record rather than starting an empty one.
 */
export function records(text: string, delimiter: string): { raw: string; end: string; cells: string[] }[] {
  const out: { raw: string; end: string; cells: string[] }[] = []
  let start = 0
  let cells: string[] = []
  let value = ''
  let quoted = false
  // Nothing read into this field yet: a quote opens a quoted value only here.
  let fresh = true
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          value += '"'
          i++
        } else {
          quoted = false
        }
      } else {
        value += char
      }
      continue
    }
    if (char === '"' && fresh) {
      quoted = true
      fresh = false
      continue
    }
    if (char === delimiter) {
      cells.push(value)
      value = ''
      fresh = true
      continue
    }
    if (char === '\n' || (char === '\r' && text[i + 1] === '\n')) {
      const end = char === '\r' ? '\r\n' : '\n'
      cells.push(value)
      out.push({ raw: text.slice(start, i), end, cells })
      i += end.length - 1
      start = i + 1
      cells = []
      value = ''
      fresh = true
      continue
    }
    value += char
    fresh = false
  }
  if (start < text.length) {
    cells.push(value)
    out.push({ raw: text.slice(start), end: '', cells })
  }
  return out
}

/** One record into fields, following RFC 4180's doubled-quote escaping. */
export function parse(line: string, delimiter: string): string[] {
  return records(line, delimiter)[0]?.cells ?? ['']
}

/** Fields back into a line, quoting only what has to be quoted. */
export function serialise(cells: string[], delimiter: string): string {
  return cells
    .map((cell) => {
      const needsQuotes =
        cell.includes(delimiter) || cell.includes('"') || cell.includes('\n') || cell.includes('\r')
      return needsQuotes ? `"${cell.replace(/"/g, '""')}"` : cell
    })
    .join(delimiter)
}
