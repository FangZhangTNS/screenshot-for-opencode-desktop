import { Plugin } from "@opencode/plugin"
import {
  captureRegion,
  copyImageToClipboard,
  pasteClipboardToDesktop,
  preparePasteToDesktop,
  readSettingsJson,
  saveTempImage,
  sendPasteToDesktop,
  writeSettingsJson,
} from "./capture-host"
import { ScreenshotRpc } from "./rpc"
import { disposeNativeHelper, warmupNativeHelper } from "./win-helper"

export default Plugin.define({
  id: "screenshot-for-opencode-desktop",
  async setup(ctx) {
    warmupNativeHelper()
    const reg = await ctx.rpc.register(ScreenshotRpc as any, {
      region: async (input?: {
        hideWindow?: boolean
        directClipboard?: boolean
        bx?: number
        by?: number
        bw?: number
        bh?: number
      }) => captureRegion(input),
      readSettings: async () => ({ json: readSettingsJson() }),
      writeSettings: async (input: { patch: string }) => ({ json: writeSettingsJson(input.patch) }),
      copyImage: async (input: { dataUrl: string }) => ({ ok: await copyImageToClipboard(input.dataUrl) }),
      preparePaste: async (input?: { dataUrl?: string; bx?: number; by?: number; bw?: number; bh?: number }) =>
        preparePasteToDesktop(input),
      sendPaste: async (input?: { hwnd?: string; bx?: number; by?: number; bw?: number; bh?: number }) =>
        sendPasteToDesktop(input),
      pasteToDesktop: async () => ({ ok: await pasteClipboardToDesktop() }),
      saveTemp: async (input: { dataUrl: string }) => ({ path: saveTempImage(input.dataUrl) }),
    })
    return () => {
      reg.dispose?.()
      disposeNativeHelper()
    }
  },
})
