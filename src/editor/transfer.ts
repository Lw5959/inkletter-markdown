import { EditorState, StateEffect, type Extension, type Transaction } from '@codemirror/state'
import { history, isolateHistory, redo, redoDepth, undo, undoDepth } from '@codemirror/commands'
import type { EditorHistory } from '../contracts'
import { encode, encodedOffset, originalSlice, rawBuffer, rawHistory, restoreRaw } from './buffer'

const bufferFields = [rawBuffer, rawHistory, history()]

// CodeMirror 的 historyField.toJSON 不包含 restoreRaw。只在移窗时遍历不可变状态的副本，
// 按撤销分组记录原始插入文本，避免撤销删除时把 CRLF、CR 还原成 LF。
export function exportHistory(source: EditorState): EditorHistory | undefined {
  const depth = undoDepth(source)
  if (!depth && !redoDepth(source)) return
  let state = source.update({ effects: StateEffect.reconfigure.of(bufferFields) }).state
  const dispatch = (transaction: Transaction) => { state = transaction.state }
  for (let index = 0; index < depth; index++) undo({ state, dispatch })
  const base = originalSlice(state.doc, state.field(rawBuffer))
  const steps: EditorHistory['steps'] = []
  const record = (transaction: Transaction) => {
    const { anchor, head } = state.selection.main
    const before = state.doc
    state = transaction.state
    // 合并 CR 和 LF 时，规范化后的变化区间可能落在保留的换行符任意一侧。
    // 连同相邻换行一起记录；只有换行类型变化时，CodeMirror 的变更集为空。
    let from = transaction.changes.empty ? 0 : before.length
    let to = before.length
    transaction.changes.iterChangedRanges((start, end) => { from = Math.min(from, start); to = end })
    if (from && before.lineAt(from).from === from) from--
    if (to < before.length && before.lineAt(to).to === to) to++
    const insert = originalSlice(state.doc, state.field(rawBuffer), from, to + state.doc.length - before.length)
    steps.push({ selection: { anchor, head }, from, to, insert })
  }
  const count = redoDepth(state)
  for (let index = 0; index < count; index++) redo({ state, dispatch: record })
  return { base, depth, steps }
}

export function restoreHistory(markdown: string, saved: EditorHistory, extensions: Extension) {
  const base = encode(saved.base)
  let state = EditorState.create({ doc: base.doc, extensions: [bufferFields, rawBuffer.init(() => base.raw)] })
  for (const { from, to, selection, insert } of saved.steps) {
    state = state.update({ selection }).state
    const before = state.field(rawBuffer)
    const change = encode(insert)
    const raw = before.replace(encodedOffset(state.doc, before, from), encodedOffset(state.doc, before, to), change.raw)
    state = state.update({
      changes: { from, to, insert: change.doc },
      effects: restoreRaw.of(raw), annotations: isolateHistory.of('full'),
    }).state
  }
  // 重放全栈后退回移动前的历史位置，安装视图前核对原文，失败时由原窗口保留标签。
  for (let index = saved.depth; index < saved.steps.length; index++) {
    undo({ state, dispatch: transaction => { state = transaction.state } })
  }
  if (originalSlice(state.doc, state.field(rawBuffer)) !== markdown) throw new Error('无法完整恢复文档的撤销记录')
  return state.update({ effects: StateEffect.reconfigure.of(extensions) }).state
}
