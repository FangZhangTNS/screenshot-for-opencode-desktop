import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { EDITOR_HTML } from "./editor-html"
import { MESSAGES } from "./messages"

interface ShotSettings {
  hideWindow: boolean
  sendMode: "edit" | "direct"
  hotkey: string
  language: "en" | "zh"
}

interface CaptureReply {
  kind: string
  base64: string
  text: string
  directReady?: boolean
  focusedWindow?: boolean
  hwnd?: string
}

interface PreparePasteReply {
  ok: boolean
  focusedWindow: boolean
  hwnd: string
}

interface SendPasteReply {
  ok: boolean
  reason: string
}

const DEFAULT_SETTINGS: ShotSettings = {
  hideWindow: true,
  sendMode: "edit",
  hotkey: "",
  language: "en",
}

const EDITOR_LABEL_KEYS = [
  "edRect", "edEllipse", "edLine", "edArrow", "edBrush", "edMosaic", "edBlur",
  "edMosaicSize", "edBlurRadius", "edMarker", "edCrop", "edMarkerSize", "edText",
  "edEraser", "edWidth", "edFont", "edBold", "edItalic", "edUnderline", "edOutline",
  "edBackground", "edFontFamily", "edFontAuto", "edFontSerif", "edFontMono",
  "edFontHand", "edAlignLeft", "edAlignCenter", "edAlignRight", "edLineHeight",
  "edUndo", "edRedo", "edOpen", "edSave", "edCopy", "edCancel", "edConfirm",
  "edSaveFail", "edExportFail", "edCancelled", "edWaiting", "edLoadFail",
  "edDiscardAsk", "edCancelAsk", "edCloseAsk", "edTooLarge", "edSaved", "edCopied",
  "edCopyFail", "edTitle", "edCancelShot", "edEraserHint", "edAriaTools",
  "edAriaCanvas", "edAriaText",
]

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, "")
  const len = clean.length
  let pad = 0
  if (clean.endsWith("==")) pad = 2
  else if (clean.endsWith("=")) pad = 1
  const out = new Uint8Array(Math.max(0, ((len * 3) >> 2) - pad))
  let o = 0
  for (let i = 0; i < len; i += 4) {
    const a = B64_ALPHA.indexOf(clean[i])
    const b = B64_ALPHA.indexOf(clean[i + 1])
    const c = clean[i + 2] === "=" ? 0 : B64_ALPHA.indexOf(clean[i + 2])
    const d = clean[i + 3] === "=" ? 0 : B64_ALPHA.indexOf(clean[i + 3])
    const n = (a << 18) | (b << 12) | (c << 6) | d
    if (o < out.length) out[o++] = (n >> 16) & 0xff
    if (o < out.length) out[o++] = (n >> 8) & 0xff
    if (o < out.length) out[o++] = n & 0xff
  }
  return out
}

function unwrapRpc<T = unknown>(json: unknown): T | null {
  if (json && typeof json === "object" && "output" in (json as Record<string, unknown>)) {
    return (json as { output: T }).output
  }
  return (json as T) ?? null
}

function timestampName(ext: string): string {
  const now = new Date()
  const pad = (v: number) => String(v).padStart(2, "0")
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `screenshot-${stamp}.${ext}`
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Browser = ctx.GetService("Browser")
  const Composer = ctx.GetService("Composer")
  const Commands = ctx.GetService("Commands")
  const Popover = ctx.GetService("Popover")
  const Layout = ctx.GetService("Layout")
  const Embeds = ctx.GetService("Embeds")
  const Windows = ctx.GetService("Windows")
  const Workspace = ctx.GetService("Workspace")
  const Images = ctx.GetService("Images")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()

  let settings: ShotSettings = {
    ...DEFAULT_SETTINGS,
    language: I18n.Locale().id.toLowerCase().startsWith("zh") ? "zh" : "en",
  }
  let busy = false
  let editorEmbedId = ""
  let pendingDataUrl = ""
  let runSeq = 0
  let currentRunNonce = ""
  let fallbackPreviewImage: ImageId | null = null

  function tr(key: string): string {
    const lang: "en" | "zh" = settings.language === "zh" ? "zh" : "en"
    return MESSAGES[lang]?.[key] ?? MESSAGES.en?.[key] ?? I18n.T(key)
  }

  function sendEditorRun(embedId: string) {
    if (!pendingDataUrl || !embedId) return
    Embeds.PostMessage(embedId, {
      type: "run",
      nonce: currentRunNonce,
      dataUrl: pendingDataUrl,
      labels: collectEditorLabels(),
    })
  }

  async function callRpc<T = any>(method: string, input: Record<string, unknown> = {}): Promise<T | null> {
    const res = await Server.RpcAsync("screenshot-for-opencode-desktop", method, input)
    if (!res.ok) return null
    return unwrapRpc<T>(res.json)
  }

  function loadSettings() {
    if (!Server.IsLive()) return
    task.spawn(async () => {
      const reply = await callRpc<{ json?: string }>("readSettings", {})
      if (!reply?.json) return
      try {
        const parsed = JSON.parse(reply.json) as Partial<ShotSettings>
        settings = { ...DEFAULT_SETTINGS, ...parsed }
        changed.Fire()
      } catch {}
    })
  }

  function saveSettingsPatch(patch: Partial<ShotSettings>) {
    settings = { ...settings, ...patch }
    changed.Fire()
    task.spawn(async () => {
      const reply = await callRpc<{ json?: string }>("writeSettings", { patch: JSON.stringify(patch) })
      if (reply?.json) {
        try {
          settings = { ...DEFAULT_SETTINGS, ...(JSON.parse(reply.json) as Partial<ShotSettings>) }
          changed.Fire()
        } catch {}
      }
    })
  }

  function collectEditorLabels(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const key of EDITOR_LABEL_KEYS) {
      out[key] = tr(key)
    }
    return out
  }

  function closeEditorWindow() {
    if (editorEmbedId) {
      try {
        Embeds.Close(editorEmbedId)
      } catch {}
      editorEmbedId = ""
    }
    if (fallbackPreviewImage) {
      try {
        Images.Release(fallbackPreviewImage)
      } catch {}
      fallbackPreviewImage = null
    }
    pendingDataUrl = ""
    currentRunNonce = ""
    if (Windows.IsOpen("editor")) {
      Windows.Close("editor")
    }
    changed.Fire()
  }

  async function saveImageWithDialog(dataUrl: string): Promise<"saved" | "cancelled" | "failed"> {
    const comma = dataUrl.indexOf(",")
    if (comma < 0) return "failed"
    const header = dataUrl.slice(0, comma)
    const ext = header.includes("image/jpeg") ? "jpg" : "png"
    const bytes = base64ToBytes(dataUrl.slice(comma + 1))
    if (bytes.length === 0) return "failed"
    const ok = await Workspace.SaveFileAsAsync(timestampName(ext), bytes)
    return ok ? "saved" : "cancelled"
  }

  function parentBoundsPayload(): { bx?: number; by?: number; bw?: number; bh?: number } {
    const b = Windows.ParentBounds()
    if (!b) return {}
    return { bx: b.x, by: b.y, bw: b.width, bh: b.height }
  }

  async function waitForComposerFocus(maxMs: number): Promise<boolean> {
    if (!Composer.Active()) return false
    Composer.Focus()
    if (Composer.Focused()) return true
    const step = 0.015
    const maxSteps = Math.max(1, Math.ceil(maxMs / 15))
    for (let i = 1; i <= maxSteps; i++) {
      await task.wait(step)
      if (Composer.Focused()) return true
      if (i === 4 || i === 10 || i === 18) {
        Composer.Focus()
      }
    }
    return Composer.Focused()
  }

  async function focusComposerAndPaste(preferredHwnd?: string) {
    if (!Composer.Active()) {
      Toast.Success(tr("toastCopied"))
      return
    }
    const bounds = parentBoundsPayload()
    const focusedComposer = await waitForComposerFocus(420)
    if (!focusedComposer) {
      // Re-assert OS foreground once in case a closing window or snip overlay stole focus.
      const rePrep = await callRpc<PreparePasteReply>("preparePaste", bounds)
      if (!rePrep?.ok || !rePrep.focusedWindow) {
        Toast.Success(tr("toastCopied"))
        return
      }
      preferredHwnd = rePrep.hwnd || preferredHwnd
      await waitForComposerFocus(240)
    }

    const sent = await callRpc<SendPasteReply>("sendPaste", {
      hwnd: preferredHwnd || "0",
      ...bounds,
    })
    if (sent?.ok) {
      Toast.Success(tr("toastAttached"))
      return
    }
    Toast.Success(tr("toastCopied"))
  }

  async function deliverImage(dataUrl: string) {
    const bounds = parentBoundsPayload()
    const prep = await callRpc<PreparePasteReply>("preparePaste", { dataUrl, ...bounds })
    if (!prep?.ok) {
      Toast.Error(tr("toastFailed"))
      return
    }
    if (!prep.focusedWindow) {
      Toast.Success(tr("toastCopied"))
      return
    }
    await focusComposerAndPaste(prep.hwnd)
  }

  async function openEditor(dataUrl: string) {
    closeEditorWindow()
    pendingDataUrl = dataUrl
    currentRunNonce = `shot_${++runSeq}_${Date.now()}`

    if (Embeds.Available()) {
      const id = await Embeds.CreateAsync({
        html: EDITOR_HTML,
        title: tr("edTitle"),
        width: 860,
        height: 580,
        backgroundColor: ui.hex("#141414"),
      })
      editorEmbedId = id
      Windows.Open("editor", { title: tr("edTitle"), width: 860, height: 580 })
      changed.Fire()
      if (Embeds.State(id).status === "ready") {
        sendEditorRun(id)
      }
      return
    }

    fallbackPreviewImage = Images.Load(dataUrl)
    Windows.Open("editor", { title: tr("edTitle"), width: 860, height: 580 })
    changed.Fire()
  }

  function startCapture() {
    if (busy) {
      Toast.Info(tr("toastBusy"))
      return
    }
    if (!Server.IsLive()) return
    Popover.Close()
    busy = true
    changed.Fire()

    const directMode = settings.sendMode === "direct"
    if (!directMode && Browser.Available()) {
      try {
        Browser.Prepare(60)
      } catch {}
    }

    const bounds = parentBoundsPayload()
    task.spawn(async () => {
      try {
        const result = await callRpc<CaptureReply>("region", {
          hideWindow: settings.hideWindow,
          directClipboard: directMode,
          ...bounds,
        })
        if (!result) {
          Toast.Error(tr("toastFailed"))
          return
        }
        if (result.kind === "cancelled") {
          Toast.Info(tr("toastCancelled"))
          return
        }
        if (result.kind !== "ok") {
          Toast.Error(tr("toastFailed"), result.text || "")
          return
        }
        if (directMode && result.directReady) {
          if (result.focusedWindow) {
            await focusComposerAndPaste(result.hwnd)
          } else {
            const prep = await callRpc<PreparePasteReply>("preparePaste", bounds)
            if (prep?.ok && prep.focusedWindow) {
              await focusComposerAndPaste(prep.hwnd)
            } else {
              Toast.Success(tr("toastCopied"))
            }
          }
          return
        }
        if (!result.base64) {
          Toast.Error(tr("toastFailed"), result.text || "")
          return
        }
        const dataUrl = `data:image/jpeg;base64,${result.base64}`
        if (directMode) {
          await deliverImage(dataUrl)
        } else {
          await openEditor(dataUrl)
        }
      } finally {
        busy = false
        changed.Fire()
      }
    })
  }

  Embeds.Changed.Connect((embedId) => {
    if (!embedId || embedId !== editorEmbedId || !pendingDataUrl) return
    if (Embeds.State(embedId).status === "ready") {
      sendEditorRun(embedId)
    }
  })

  Embeds.Message.Connect((embedId, payload) => {
    if (!embedId || embedId !== editorEmbedId) return
    if (!payload || typeof payload !== "object") return
    const msg = payload as Record<string, unknown>

    if (msg.type === "ready" && pendingDataUrl) {
      sendEditorRun(embedId)
      return
    }

    if (msg.type === "copy" && typeof msg.reqId === "string" && typeof msg.dataUrl === "string") {
      const reqId = msg.reqId
      const url = msg.dataUrl
      task.spawn(async () => {
        const res = await callRpc<{ ok?: boolean }>("copyImage", { dataUrl: url })
        if (editorEmbedId === embedId) {
          Embeds.PostMessage(embedId, { type: "reply", reqId, result: Boolean(res?.ok) })
        }
      })
      return
    }

    if (msg.type === "save" && typeof msg.reqId === "string" && typeof msg.dataUrl === "string") {
      const reqId = msg.reqId
      const url = msg.dataUrl
      task.spawn(async () => {
        const status = await saveImageWithDialog(url)
        if (editorEmbedId === embedId) {
          Embeds.PostMessage(embedId, { type: "reply", reqId, result: status })
        }
      })
      return
    }

    if (msg.type === "done" && typeof msg.dataUrl === "string") {
      const finalUrl = msg.dataUrl
      closeEditorWindow()
      task.spawn(async () => {
        await deliverImage(finalUrl)
      })
      return
    }

    if (msg.type === "cancelled") {
      closeEditorWindow()
      Toast.Info(tr("toastCancelled"))
      return
    }

    if (msg.type === "error") {
      closeEditorWindow()
      Toast.Error(tr("toastFailed"), typeof msg.message === "string" ? msg.message : "")
    }
  })

  Server.Connected.Connect((up) => {
    changed.Fire()
    if (up) loadSettings()
  })

  I18n.Changed.Connect(() => changed.Fire())

  loadSettings()

  // Exact 1:1 composer toolbar entry: compact camera icon + caret settings dropdown.
  ctx.AddSlot({
    id: "composer-shot",
    at: "composer.toolbar",
    order: 20,
    render: (view) => {
      const ver = changed.Version()
      if (!Server.IsLive()) return null
      const menuOpen = Popover.IsOpen("shot-menu")
      return view.Memo(
        "composer-shot-bar",
        `${busy}:${menuOpen}:${settings.language}:${I18n.Locale().id}:${ver}`,
        () =>
          ui.row({ gap: 0, align: "center" }, [
            ui.iconButton({
              key: "shot-btn",
              icon: "camera",
              size: "small",
              variant: "ghost",
              label: tr("shot"),
              help: tr("shot"),
              keybind: "screenshot-for-opencode-desktop.capture",
              disabled: busy,
              onPress: view.Handler(() => startCapture()),
            }),
            ui.iconButton({
              key: "shot-caret",
              icon: "caret",
              size: "small",
              variant: "ghost",
              label: tr("shotSettings"),
              help: tr("shotSettings"),
              menuTrigger: true,
              expanded: menuOpen,
              onPress: view.Handler(() => {
                Popover.Toggle({
                  id: "shot-menu",
                  anchorKey: "shot-caret",
                  triggerKey: "shot-caret",
                  side: "top",
                  align: "start",
                  gap: 8,
                })
              }),
            }),
          ]),
      )
    },
  })

  // Exact 1:1 4-section caret dropdown menu matching original composer.ts.
  ctx.AddPopover({
    id: "shot-menu",
    title: tr("shotSettings"),
    width: 268,
    render: (view) => {
      const boundKey = Commands.Keybind("screenshot-for-opencode-desktop.capture") || settings.hotkey || ""
      return view.Memo(
        "shot-menu-body",
        `${settings.hideWindow}:${settings.sendMode}:${settings.language}:${boundKey}:${I18n.Locale().id}:${changed.Version()}`,
        () =>
          ui.col(
            {
              w: 260,
              minW: 260,
              pad: 12,
              gap: 8,
              align: "stretch",
              fill: "bg-base",
              border: "border-base",
              borderWidth: 1,
              radius: 10,
              shadow: "floating",
            },
            [
              ui.checkbox({
                checked: settings.hideWindow,
                text: tr("hideWindowLabel"),
                onChange: view.Handler((ev) => saveSettingsPatch({ hideWindow: Boolean(ev.checked) })),
              }),
              ui.divider(),
              ui.text(tr("sendModeLabel"), { size: 12, color: "text-weak" }),
              ui.col({ gap: 4 }, [
                ui.radio({
                  checked: settings.sendMode === "direct",
                  text: tr("modeDirect"),
                  onChange: view.Handler(() => saveSettingsPatch({ sendMode: "direct" })),
                }),
                ui.radio({
                  checked: settings.sendMode !== "direct",
                  text: tr("modeEdit"),
                  onChange: view.Handler(() => saveSettingsPatch({ sendMode: "edit" })),
                }),
              ]),
              ui.divider(),
              ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(tr("hotkeyRow"), { size: 12, color: "text-weak" }),
                ui.box({ grow: 1, px: 8, py: 4, radius: 6, fill: "surface-1", center: true }, [
                  ui.text(boundKey || tr("notSet"), { size: 12, mono: true }),
                ]),
              ]),
              ui.row({ w: "full", gap: 6 }, [
                ui.button({
                  grow: 1,
                  size: "small",
                  variant: "primary",
                  text: tr("bind"),
                  onPress: view.Handler(() => {
                    Popover.Close()
                    Layout.OpenSettings()
                  }),
                }),
              ]),
              ui.divider(),
              ui.text(tr("languageLabel"), { size: 12, color: "text-weak" }),
              ui.row({ w: "full", gap: 6 }, [
                ui.button({
                  grow: 1,
                  size: "small",
                  variant: settings.language === "en" ? "primary" : "neutral",
                  text: "English",
                  onPress: view.Handler(() => saveSettingsPatch({ language: "en" })),
                }),
                ui.button({
                  grow: 1,
                  size: "small",
                  variant: settings.language === "zh" ? "primary" : "neutral",
                  text: "\u4e2d\u6587",
                  onPress: view.Handler(() => saveSettingsPatch({ language: "zh" })),
                }),
              ]),
            ],
          ),
      )
    },
  })

  // Original full-featured canvas annotation editor window.
  ctx.AddWindow({
    id: "editor",
    title: I18n.T("edTitle"),
    width: 960,
    height: 640,
    minWidth: 640,
    minHeight: 460,
    resizable: true,
    onClose: () => {
      if (editorEmbedId) {
        try {
          Embeds.Close(editorEmbedId)
        } catch {}
        editorEmbedId = ""
      }
      if (fallbackPreviewImage) {
        try {
          Images.Release(fallbackPreviewImage)
        } catch {}
        fallbackPreviewImage = null
      }
      pendingDataUrl = ""
      changed.Fire()
    },
    render: (view) => {
      const imgStatus = fallbackPreviewImage ? Images.State(fallbackPreviewImage).status : ""
      return view.Memo(
        "shot-editor-win",
        `${editorEmbedId}:${Boolean(fallbackPreviewImage)}:${imgStatus}:${changed.Version()}`,
        () => {
          if (editorEmbedId) {
            return ui.embed({
              embed: editorEmbedId,
              w: "full",
              h: "full",
              label: I18n.T("edTitle"),
            })
          }
          return ui.col({ w: "full", h: "full", pad: 12, gap: 10, fill: "bg-base" }, [
            ui.box({ grow: 1, w: "full", minH: 0, center: true, fill: "surface-1", radius: 8 }, [
              fallbackPreviewImage
                ? ui.image({ image: fallbackPreviewImage, w: "full", h: "full", fit: "contain" })
                : ui.text(I18n.T("edWaiting"), { color: "text-weak" }),
            ]),
            ui.row({ w: "full", gap: 8, justify: "end" }, [
              ui.button({
                text: I18n.T("cancel"),
                variant: "ghost",
                onPress: view.Handler(() => closeEditorWindow()),
              }),
              ui.button({
                text: I18n.T("save"),
                variant: "neutral",
                onPress: view.Handler(() => {
                  const url = pendingDataUrl
                  if (!url) return
                  task.spawn(async () => {
                    const st = await saveImageWithDialog(url)
                    if (st === "saved") Toast.Success(I18n.T("toastSaved"))
                    else if (st === "failed") Toast.Error(I18n.T("toastSaveFailed"))
                  })
                }),
              }),
              ui.button({
                text: I18n.T("copy"),
                variant: "neutral",
                onPress: view.Handler(() => {
                  const url = pendingDataUrl
                  if (!url) return
                  task.spawn(async () => {
                    const res = await callRpc<{ ok?: boolean }>("copyImage", { dataUrl: url })
                    if (res?.ok) Toast.Success(I18n.T("toastCopied"))
                    else Toast.Error(I18n.T("toastFailed"))
                  })
                }),
              }),
              ui.button({
                text: I18n.T("send"),
                variant: "primary",
                onPress: view.Handler(() => {
                  const url = pendingDataUrl
                  closeEditorWindow()
                  if (url) task.spawn(async () => deliverImage(url))
                }),
              }),
            ]),
          ])
        },
      )
    },
  })

  ctx.AddCommand({
    id: "capture",
    title: I18n.T("captureCommand"),
    group: "Screenshot",
    section: "prompt",
    bind: "alt+shift+s",
    enabled: () => !busy && Server.IsLive(),
    run: () => startCapture(),
  })
})
