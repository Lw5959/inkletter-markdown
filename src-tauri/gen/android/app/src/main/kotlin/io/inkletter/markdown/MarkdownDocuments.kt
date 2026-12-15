package io.inkletter.markdown

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintManager
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

@InvokeArg
class PickDocumentArgs { var name: String? = null; var mime: String? = null; var multiple: Boolean = false }

@InvokeArg
class WorkspaceArgs { lateinit var uri: String }

@InvokeArg
class PrintArgs { lateinit var name: String; lateinit var html: String }

@InvokeArg
class ClipboardImageArgs { lateinit var data: String }

@InvokeArg
class DescriptorArgs { lateinit var uri: String; var write: Boolean = false }

@InvokeArg
class AppearanceArgs { var light: Boolean = true; lateinit var color: String }

@InvokeArg
class BackNavigationArgs { var enabled: Boolean = false; var animated: Boolean = false }

@InvokeArg
class UrlArgs { lateinit var url: String }

@InvokeArg
class UpdateArgs { lateinit var path: String }

@TauriPlugin
class MarkdownDocuments(private val activity: Activity) : Plugin(activity) {
    private val grants = ConcurrentHashMap<Uri, Int>()
    private val fileWorker = Executors.newSingleThreadExecutor()

    @Command
    fun pickDocument(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(PickDocumentArgs::class.java)
            val name = args.name
            val intent = Intent(if (name == null) Intent.ACTION_OPEN_DOCUMENT else Intent.ACTION_CREATE_DOCUMENT)
            intent.addCategory(Intent.CATEGORY_OPENABLE)
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            if (name == null) {
                // 部分文件提供方把 .md 上报为普通文本或二进制，打开时由 Rust 验证 UTF-8。
                // 传入 `*/*` 时（例如 AI 附件选择图片/PDF/Office）放开 MIME 过滤。
                intent.type = "*/*"
                if (args.mime != "*/*") {
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, args.mime?.let { arrayOf(it, "text/plain", "application/octet-stream") }
                        ?: arrayOf("text/*", "application/octet-stream"))
                }
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, args.multiple)
            } else {
                intent.type = args.mime ?: "text/markdown"
                intent.putExtra(Intent.EXTRA_TITLE, name)
            }
            startActivityForResult(invoke, intent, "documentPicked")
        } catch (error: Exception) {
            invoke.reject("无法打开系统文件选择器", error)
        }
    }

    @Command
    fun pickWorkspace(invoke: Invoke) {
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
            startActivityForResult(invoke, intent, "documentPicked")
        } catch (error: Exception) {
            invoke.reject("无法打开系统文件夹选择器", error)
        }
    }

    @ActivityCallback
    fun documentPicked(invoke: Invoke, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            invoke.resolve(JSObject())
            return
        }
        val uris = (data.clipData?.let { clip -> List(clip.itemCount) { clip.getItemAt(it).uri } } ?: listOf(data.data))
            .filterNotNull().filter { it.scheme == "content" }.distinct()
        if (uris.isEmpty()) {
            invoke.reject("文件提供方没有返回可访问的文档")
            return
        }
        val flags = data.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        for (uri in uris) {
            grants[uri] = (grants[uri] ?: 0) or flags
            try {
                activity.contentResolver.takePersistableUriPermission(uri, flags)
            } catch (_: SecurityException) {
                // 提供方仅授予临时访问时，仍可在当前会话中打开。
            }
        }
        invoke.resolve(JSObject().put("uri", uris.first().toString()).put("uris", JSONArray(uris.map { it.toString() })))
    }

    private fun grantFlags(uri: Uri): Int {
        val saved = activity.contentResolver.persistedUriPermissions.firstOrNull { it.uri == uri }
        var flags = grants[uri] ?: 0
        if (saved?.isReadPermission == true) flags = flags or Intent.FLAG_GRANT_READ_URI_PERMISSION
        if (saved?.isWritePermission == true) flags = flags or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        return flags
    }

    @Command
    fun workspace(invoke: Invoke) = fileWorker.execute {
        try {
            val tree = Uri.parse(invoke.parseArgs(WorkspaceArgs::class.java).uri)
            require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree) &&
                (grantFlags(tree) and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0) { "工作区权限已失效，请重新选择文件夹" }
            val resolver = activity.contentResolver
            val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
            val markdownExtensions = setOf(
                "md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "mdtxt", "mdtext", "text", "txt", "rmd", "qmd", "mdx"
            )
            val ignoredDirs = setOf(".git", "node_modules", "target", ".DS_Store")
            val entries = JSONArray()
            var visited = 0
            var truncated = false
            var unreadable = 0
            fun scan(id: String, prefix: String, depth: Int) {
                if (depth > 24) { truncated = true; return }
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
                // 保留已经可读的文件，并将未覆盖的目录告诉检索界面。
                try { resolver.query(children, columns, null, null, null)?.use { cursor ->
                    while (cursor.moveToNext()) {
                        if (++visited > 4096) { truncated = true; return }
                        val docId = cursor.getString(0) ?: continue
                        val name = cursor.getString(1)?.takeIf { it.isNotEmpty() } ?: continue
                        if (name in ignoredDirs || name.startsWith('.')) continue
                        val path = prefix + name
                        val mime = cursor.getString(2)
                        val image = imageMime(name, mime) != null
                        if (mime == DocumentsContract.Document.MIME_TYPE_DIR) scan(docId, "$path/", depth + 1)
                        else if (image || (name.contains('.') && name.substringAfterLast('.').lowercase() in markdownExtensions)) {
                            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, docId)
                            val entry = JSObject().put("uri", uri.toString()).put("path", path).put("name", name)
                            if (image) entry.put("kind", "image")
                            entries.put(entry)
                        }
                    }
                } ?: error("文件提供方无法列出目录") } catch (error: Exception) {
                    if (depth == 0) throw error
                    unreadable++
                }
            }
            scan(DocumentsContract.getTreeDocumentId(tree), "", 0)
            invoke.resolve(JSObject().put("entries", entries).put("truncated", truncated).put("unreadable", unreadable))
        } catch (error: Exception) {
            invoke.reject(error.message ?: "无法读取工作区，请重新选取文件夹", error)
        }
    }

    private fun imageMime(name: String, reported: String?): String? {
        if (reported?.startsWith("image/") == true) return reported
        val extension = name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)?.takeIf { it.startsWith("image/") }
    }

    @Command
    fun descriptor(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(DescriptorArgs::class.java)
            val uri = Uri.parse(args.uri)
            val resolver = activity.contentResolver
            val flags = if (DocumentsContract.isTreeUri(uri)) {
                val tree = DocumentsContract.buildTreeDocumentUri(requireNotNull(uri.authority), DocumentsContract.getTreeDocumentId(uri))
                grantFlags(tree) or grantFlags(uri)
            } else grantFlags(uri)
            val canRead = (flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0
            val canWrite = (flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0
            if (uri.scheme != "content" || !canRead || (args.write && !canWrite)) {
                invoke.reject("文档访问权限已失效或文件为只读，请重新打开文件或另存副本")
                return
            }
            val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            } ?: "未命名.md"
            val imageMime = imageMime(name, runCatching { resolver.getType(uri) }.getOrNull())
            val fd = resolver.openFileDescriptor(uri, if (args.write) "rw" else "r")?.use { it.detachFd() }
            if (fd == null) {
                invoke.reject("文件提供方没有返回本机可读的文档")
                return
            }
            invoke.resolve(JSObject().put("fd", fd).put("name", name).put("writable", canWrite).put("imageMime", imageMime))
        } catch (error: Exception) {
            invoke.reject("无法访问文档，请检查文件位置和权限", error)
        }
    }

    @Command
    fun takeLaunchUri(invoke: Invoke) {
        val pending = (activity as? MainActivity)?.takePendingOpen()
        if (pending == null) {
            invoke.resolve(JSObject())
            return
        }
        val (uri, flags) = pending
        grants[uri] = (grants[uri] ?: 0) or flags
        try {
            activity.contentResolver.takePersistableUriPermission(uri, flags)
        } catch (_: SecurityException) {
            // 外部文件管理器仅授予临时权限时，保留本次会话的直接访问能力。
        }
        invoke.resolve(JSObject().put("uri", uri.toString()))
    }

    @Command
    fun insets(invoke: Invoke) {
        activity.runOnUiThread { invoke.resolve((activity as MainActivity).webInsets) }
    }

    @Command
    fun backNavigation(invoke: Invoke) {
        val args = invoke.parseArgs(BackNavigationArgs::class.java)
        activity.runOnUiThread {
            (activity as MainActivity).setBackNavigation(args.enabled, args.animated)
            invoke.resolve()
        }
    }

    @Command
    fun printHtml(invoke: Invoke) {
        val args = invoke.parseArgs(PrintArgs::class.java)
        activity.runOnUiThread {
            val webView = WebView(activity)
            webView.settings.blockNetworkLoads = true
            webView.settings.allowFileAccess = false
            webView.settings.allowContentAccess = false
            webView.webViewClient = object : WebViewClient() {
                private var settled = false
                override fun onReceivedError(
                    view: WebView,
                    request: android.webkit.WebResourceRequest,
                    error: android.webkit.WebResourceError
                ) {
                    if (settled || !request.isForMainFrame) return
                    settled = true
                    view.destroy()
                    invoke.reject("无法加载打印内容")
                }
                override fun onPageFinished(view: WebView, url: String) {
                    if (settled) return
                    settled = true
                    try {
                        val manager = activity.getSystemService(PrintManager::class.java)
                            ?: error("设备没有可用的打印服务")
                        val adapter = view.createPrintDocumentAdapter(args.name)
                        // 打印预览结束前保留独立 WebView，避免离开编辑页或闭合弹窗影响导出。
                        manager.print(args.name, object : PrintDocumentAdapter() {
                            override fun onStart() { adapter.onStart() }
                            override fun onLayout(old: PrintAttributes, next: PrintAttributes, signal: CancellationSignal,
                                callback: LayoutResultCallback, extras: Bundle) { adapter.onLayout(old, next, signal, callback, extras) }
                            override fun onWrite(pages: Array<out PageRange>, destination: ParcelFileDescriptor, signal: CancellationSignal,
                                callback: WriteResultCallback) { adapter.onWrite(pages, destination, signal, callback) }
                            override fun onFinish() { adapter.onFinish(); view.destroy() }
                        }, PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).build())
                        invoke.resolve()
                    } catch (error: Exception) {
                        view.destroy()
                        invoke.reject("无法打开系统打印预览", error)
                    }
                }
            }
            webView.loadDataWithBaseURL(null, args.html, "text/html", "UTF-8", null)
        }
    }

    @Command
    fun appearance(invoke: Invoke) {
        val args = invoke.parseArgs(AppearanceArgs::class.java)
        activity.runOnUiThread {
            try {
                val content = activity.findViewById<android.view.View>(android.R.id.content)
                content.setBackgroundColor(Color.parseColor(args.color))
                val bars = WindowCompat.getInsetsController(activity.window, content)
                bars.isAppearanceLightStatusBars = args.light
                bars.isAppearanceLightNavigationBars = args.light
                invoke.resolve()
            } catch (error: IllegalArgumentException) {
                invoke.reject("无法应用系统栏配色", error)
            }
        }
    }

    @Command
    fun copyImage(invoke: Invoke) {
        val data = invoke.parseArgs(ClipboardImageArgs::class.java).data
        fileWorker.execute {
            try {
                // Android WebView 的 IPC 只传 JSON。剪贴板用 FileProvider 共享图片字节，不放文本。
                val extension = when (data.substringBefore(',').lowercase()) {
                    "data:image/png;base64" -> "png"
                    "data:image/jpeg;base64", "data:image/jpg;base64" -> "jpg"
                    "data:image/webp;base64" -> "webp"
                    "data:image/gif;base64" -> "gif"
                    else -> throw IllegalArgumentException("不支持的图片格式")
                }
                val bytes = Base64.decode(data.substringAfter(','), Base64.DEFAULT)
                val directory = File(activity.cacheDir, "clipboard-images")
                directory.mkdirs()
                // 每次使用独立 URI，避免之前拿到读取权限的应用读到后续复制的图片。
                val file = File.createTempFile("image-", ".$extension", directory)
                file.writeBytes(bytes)
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
                val clip = ClipData.newUri(activity.contentResolver, "图片", uri)
                val clipboard = activity.getSystemService(ClipboardManager::class.java) ?: error("系统剪贴板不可用")
                clipboard.setPrimaryClip(clip)
                directory.listFiles()?.filter { it != file }?.forEach { it.delete() }
                invoke.resolve()
            } catch (error: Exception) {
                invoke.reject("无法复制图片，请检查可用存储空间", error)
            }
        }
    }

    @Command
    fun installUpdate(invoke: Invoke) {
        try {
            val file = File(invoke.parseArgs(UpdateArgs::class.java).path).canonicalFile
            require(file.parentFile == File(activity.cacheDir, "updates").canonicalFile &&
                file.name.startsWith("Inkletter_") && file.name.endsWith("_android-arm64.apk") && file.isFile) {
                "找不到已校验的墨笺安装包"
            }
            // Android 8 起，由用户为当前应用授权安装来源。回到墨笺后可直接打开已下载的 APK。
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.fromParts("package", activity.packageName, null)))
                invoke.resolve(JSObject().put("status", "permission"))
                return
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            activity.startActivity(Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            invoke.resolve(JSObject().put("status", "installer"))
        } catch (error: Exception) {
            invoke.reject("无法打开系统安装器", error)
        }
    }

    @Command
    fun visitLink(invoke: Invoke) {
        try {
            val uri = Uri.parse(invoke.parseArgs(UrlArgs::class.java).url)
            if (uri.scheme !in listOf("https", "http", "mailto")) {
                invoke.reject("不支持此链接协议")
                return
            }
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
            invoke.resolve()
        } catch (error: Exception) {
            invoke.reject("无法打开链接", error)
        }
    }
}
