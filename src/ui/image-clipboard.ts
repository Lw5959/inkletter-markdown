import { invoke, isTauri } from '@tauri-apps/api/core'
import type { Editor } from '../contracts'
import { detectMac } from './shortcuts'

async function imageCanvas(src: string) {
  if (!src) throw new Error('图片未加载')
  // 剪贴板通用图片格式是 PNG。其他格式按原图像素转换，保留透明通道。
  const image = new Image()
  if (/^https?:/i.test(src)) image.crossOrigin = 'anonymous'
  image.src = src
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  canvas.getContext('2d')!.drawImage(image, 0, 0)
  return canvas
}

function decodeImage(src: string) {
  const binary = atob(src.slice(src.indexOf(',') + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function pngImage(source: string | Promise<string>) {
  const src = await source
  if (/^data:image\/png;base64,/i.test(src)) return new Blob([decodeImage(src)], { type: 'image/png' })
  const canvas = await imageCanvas(src)
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error('无法转换图片'))
  }, 'image/png'))
}

export async function copyImage(source: string | Promise<string>, notify?: (message: string) => void) {
  try {
    if (document.body.classList.contains('yy-android')) {
      const src = await source
      const data = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(src) ? src : (await imageCanvas(src)).toDataURL('image/png')
      await invoke('android_copy_image', { data })
    } else if (isTauri() && detectMac()) {
      // WebKit 可能禁止画布回读。本地文件和内嵌位图直接传原始字节，由 AppKit 处理格式。
      const src = await source
      const bytes = /^data:image\/[\w.+-]+;base64,/i.test(src) ? decodeImage(src).buffer : await (await pngImage(src)).arrayBuffer()
      await invoke('clipboard_write_image', bytes)
    } else {
      // 在用户手势回调内发起写入，异步解码由 ClipboardItem 等待。
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngImage(source) })])
    }
    notify?.('已复制图片')
  } catch {
    notify?.('无法复制图片，请确认图片可读取且允许访问剪贴板')
  }
}

export function bindImageCopy(paper: HTMLElement, editor: () => Editor | undefined, notify: (message: string) => void) {
  const copySelectedImage = () => {
    const source = editor()?.selectedImage()
    if (!source) return false
    void copyImage(source, notify)
    return true
  }
  // 在 CodeMirror 写入 Markdown 前处理单图；单元格的独立编辑器仍自行复制文本。
  paper.addEventListener('copy', event => {
    if (event.target instanceof Element && !event.target.closest('.live-cell-editor') && copySelectedImage()) {
      event.preventDefault()
    }
  }, true)
  return copySelectedImage
}
