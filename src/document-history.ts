import { invoke } from './native'
import { chooseList, reviewChanges } from './dialogs'
import type { createPages } from './ui/pages'

type Entry = { id: string; time: number; bytes: number; version: string }
type PageNavigation = Pick<ReturnType<typeof createPages>, 'push' | 'open' | 'back'>

export async function browseHistory(document: string, title: string, text: string, pages?: PageNavigation) {
  const entries = await invoke<Entry[]>('document_history_list', { document })
  if (!entries.length) {
    await chooseList('文档历史', '还没有旧版本。保存修改后，这里会保留被替换的版本。', [], pages)
    return
  }
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
  const id = await chooseList('文档历史', `查看「${title}」的旧版本。`, entries.map(entry => ({
    value: entry.id,
    label: `${format.format(entry.time)} · ${Math.max(1, Math.ceil(entry.bytes / 1024))} KiB`,
  })), pages)
  if (!id) return
  const replacement = await invoke<string>('document_history_read', { document, id })
  if (replacement === text) return
  const selection = await reviewChanges('对比并恢复版本', '恢复会替换编辑器中的正文。当前稿会先存入本地历史。',
    [{ path: id, name: title, text, replacement }], '恢复到编辑器', false, [], pages)
  if (selection.has(id)) return replacement
}

export function keepCurrentVersion(document: string, text: string) {
  return invoke<void>('document_history_keep', { document, text })
}
