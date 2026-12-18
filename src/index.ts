import { Plugin } from "@opencode/plugin"
import {
  captureRegion,
  copyImageToClipboard,
  pasteClipboardToDesktop,
  readSettingsJson,
  saveTempImage,
  writeSettingsJson,
} from "./capture-host"
import { ScreenshotRpc } from "./rpc"

export default Plugin.define({
  id: "screenshot-for-opencode-desktop",
  async setup(ctx) {
    const reg = await ctx.rpc.register(ScreenshotRpc as any, {
      region: async (input?: { hideWindow?: boolean }) => captureRegion(Boolean(input?.hideWindow)),
      readSettings: async () => ({ json: readSettingsJson() }),
      writeSettings: async (input: { patch: string }) => ({ json: writeSettingsJson(input.patch) }),
      copyImage: async (input: { dataUrl: string }) => ({ ok: await copyImageToClipboard(input.dataUrl) }),
      pasteToDesktop: async () => ({ ok: await pasteClipboardToDesktop() }),
      saveTemp: async (input: { dataUrl: string }) => ({ path: saveTempImage(input.dataUrl) }),
    })
    return () => {
      reg.dispose?.()
    }
  },
})
