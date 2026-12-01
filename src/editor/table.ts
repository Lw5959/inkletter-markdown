import type { TableOperation } from '../contracts'

export const tablePreviewLimit = 128_000

// 与 markdown-it 使用相同的分列规则。紧邻反斜杠的竖线属于原单元格。
export function cellRanges(line: string) {
  const pipes = Array.from(line.matchAll(/(?<!\\)\|/g), match => match.index)
  const leading = pipes.length > 0 && !line.slice(0, pipes[0]).trim()
  const trailing = pipes.length > 0 && !line.slice(pipes[pipes.length - 1] + 1).trim()
  const boundaries = [...(leading ? [] : [-1]), ...pipes, ...(trailing ? [] : [line.length])]
  return boundaries.slice(1).map((end, column) => {
    const start = boundaries[column] + 1
    const source = line.slice(start, end)
    const trimmed = source.trim()
    const from = start + (trimmed ? source.length - source.trimStart().length : Math.min(source.length, 1))
    return { from, to: from + trimmed.length }
  })
}

export type TableCell = { row: number; column: number; rows: number; columns: number }

export function canEditTable(operation: TableOperation, { row, column, rows, columns }: TableCell) {
  // 表头和分隔行固定，表体允许为空。至少留一列才能保持 GFM 表格。
  switch (operation) {
    case 'row-above': case 'delete-row': return row > 0
    case 'row-up': return row > 1
    case 'row-down': return row > 0 && row < rows - 1
    case 'column-left': return column > 0
    case 'column-right': return column < columns - 1
    case 'delete-column': return columns > 1
    default: return true
  }
}

const rowSource = (cells: string[]) => '| ' + cells.join(' | ') + ' |'

export function editTable(source: string, operation: TableOperation, cell: TableCell) {
  const { row, column, rows, columns } = cell
  const parts = source.split(/(\r\n|\r|\n)/)
  const lines = parts.filter((_, index) => index % 2 === 0)
  const endings = parts.filter((_, index) => index % 2 === 1)
  const line = row === 0 ? 0 : row + 1
  let nextRow = row
  let nextColumn = column
  if (operation === 'delete') return { text: '', row: 0, column: 0 }

  switch (operation) {
    case 'row-above': case 'row-below': {
      const index = operation === 'row-above' ? line : Math.max(2, line + 1)
      lines.splice(index, 0, rowSource(Array<string>(columns).fill('')))
      const adjacent = Math.min(index - 1, endings.length - 1)
      endings.splice(index, 0, endings[adjacent])
      nextRow = index - 1
      break
    }
    case 'row-up': case 'row-down': {
      const delta = operation === 'row-up' ? -1 : 1
      ;[lines[line], lines[line + delta]] = [lines[line + delta], lines[line]]
      nextRow += delta
      break
    }
    case 'delete-row':
      lines.splice(line, 1)
      endings.splice(Math.min(line, endings.length - 1), 1)
      nextRow = Math.min(row, rows - 2)
      break
    default: {
      // 短行补足可见的空格，超出表头宽度的原文也保留。列操作同时更新分隔行的对齐标记。
      const matrix = lines.map(text => {
        const cells = cellRanges(text).map(({ from, to }) => text.slice(from, to))
        while (cells.length < columns) cells.push('')
        return cells
      })
      if (operation === 'format') {
        const widths = Array<number>(columns).fill(3)
        matrix.forEach(cells => widths.forEach((width, index) => {
          widths[index] = Math.max(width, cells[index].length)
        }))
        // 宽单元格会把每一行都拉长。超过实时预览上限时仅整理分隔符和空格。
        if (matrix.length * (widths.reduce((sum, width) => sum + width + 3, 1)) <= tablePreviewLimit) {
          matrix.forEach((cells, index) => widths.forEach((width, col) => {
            const value = cells[col]
            cells[col] = index === 1 ? value.replace(/-+/, dashes => dashes.padEnd(dashes.length + width - value.length, '-'))
              : value.padEnd(width)
          }))
        }
      } else {
        for (const [index, cells] of matrix.entries()) {
          switch (operation) {
            case 'column-before': case 'column-after':
              nextColumn = column + Number(operation === 'column-after')
              cells.splice(nextColumn, 0, index === 1 ? '---' : '')
              break
            case 'column-left': case 'column-right':
              nextColumn = column + (operation === 'column-left' ? -1 : 1)
              ;[cells[column], cells[nextColumn]] = [cells[nextColumn], cells[column]]
              break
            case 'delete-column':
              cells.splice(column, 1)
              nextColumn = Math.min(column, columns - 2)
              break
          }
        }
      }
      matrix.forEach((cells, index) => { lines[index] = rowSource(cells) })
      break
    }
  }
  return { text: lines.map((value, index) => value + (endings[index] ?? '')).join(''), row: nextRow, column: nextColumn }
}
