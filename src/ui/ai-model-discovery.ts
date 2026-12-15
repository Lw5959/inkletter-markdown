import type { AiDiscoveredModel, AiModelDiscovery, ShellActions } from '../contracts'
import { bindContextMenu, copyCommand } from './context-menu'
import { el } from './helpers'
import { icons } from './icons'

export function modelDiscovery(
  discover: NonNullable<ShellActions['listAiModels']>,
  request: () => AiModelDiscovery,
  configured: () => string[],
  apply: (models: AiDiscoveredModel[], add: boolean) => void,
) {
  const button = el('button', { type: 'button', className: 'yy-btn yy-btn-sm' },
    el('span', { className: 'yy-icon', html: icons.refresh }), '获取模型')
  const status = el('p', { className: 'yy-ai-setting-help', attrs: { role: 'status' } })
  const filter = el('input', { className: 'yy-input', type: 'search', attrs: { 'aria-label': '筛选可用模型', placeholder: '筛选可用模型' } })
  const list = el('div', { className: 'yy-ai-discovered-list', attrs: { role: 'group', 'aria-label': '可用模型' } })
  const add = el('button', { className: 'yy-btn yy-btn-primary yy-btn-sm', type: 'button', text: '添加所选' })
  const picker = el('div', { className: 'yy-ai-discovery-picker', attrs: { hidden: '' } }, filter, list, add)
  const panel = el('div', { className: 'yy-ai-discovery', attrs: { hidden: '' } }, status, picker)
  let models: AiDiscoveredModel[] = []
  const selected = new Set<string>()
  let revision = 0

  function reset() {
    revision++
    button.disabled = false
    panel.hidden = picker.hidden = true
    filter.value = ''
    selected.clear()
    models = []
    list.replaceChildren()
  }

  function render() {
    const query = filter.value.trim().toLowerCase()
    const matches = models.filter(({ id, metadata }) => id.toLowerCase().includes(query) || metadata.displayName?.toLowerCase().includes(query))
    status.textContent = matches.length > 120
      ? `共 ${matches.length} 项，已显示前 120 项，可继续筛选`
      : matches.length ? `${matches.length} 项可用模型` : '没有匹配的模型'
    list.replaceChildren(...matches.slice(0, 120).map(({ id, metadata }) => {
      const check = el('input', { type: 'checkbox' })
      check.checked = selected.has(id)
      check.addEventListener('change', () => {
        if (check.checked) selected.add(id)
        else selected.delete(id)
        add.disabled = !selected.size
      })
      const label = el('span', { text: metadata.displayName || id })
      if (metadata.displayName && metadata.displayName !== id) label.append(el('small', { text: id }))
      const row = el('label', { className: 'yy-ai-discovered-model' }, check, label)
      bindContextMenu(row, '可用模型操作', () => [
        { label: check.checked ? '取消选择此模型' : '选择此模型', run: () => check.click() },
        copyCommand('复制模型 ID', id, row),
      ], check)
      return row
    }))
    add.disabled = !selected.size
  }

  filter.addEventListener('input', render)
  add.addEventListener('click', () => {
    const count = selected.size
    if (!count) return
    apply(models.filter(model => selected.has(model.id)), true)
    reset()
    panel.hidden = false
    status.textContent = `已添加 ${count} 个模型，可以保存配置`
  })
  button.addEventListener('click', async () => {
    reset()
    const value = request()
    panel.hidden = false
    if (!value.endpoint) {
      status.textContent = '请填写 API 地址后获取模型'
      return
    }
    status.textContent = '正在获取模型…'
    button.disabled = true
    const current = revision
    try {
      const discovered = await discover(value)
      if (current !== revision || !panel.isConnected) return
      const existing = new Set(configured().map(id => id.trim()))
      const unique = [...new Map(discovered.map(model => [model.id, model])).values()]
      const updates = unique.filter(model => existing.has(model.id) && Object.keys(model.metadata).length)
      if (updates.length) apply(updates, false)
      models = unique.filter(model => !existing.has(model.id))
      if (!models.length) {
        status.textContent = updates.length ? `已获取 ${updates.length} 个现有模型的规格，可以保存配置`
          : unique.length ? '返回的模型已全部添加' : '供应商暂未返回可用模型'
        return
      }
      picker.hidden = false
      render()
    } catch (error) {
      if (current === revision && panel.isConnected) status.textContent = error instanceof Error ? error.message : String(error)
    } finally {
      if (current === revision) button.disabled = false
    }
  })
  return { button, panel, reset }
}
