import * as child from "node:child_process"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isWin11, isWindows, lang, MAX_IMAGE_DIM, MSG, snipTool, TEMP_FILES } from "./screenshot/capture"
import { readShotSettings, type ShotSettings, writeShotSettings } from "./screenshot/settings"
import { runNativeHelper } from "./win-helper"

export type CaptureKind = "ok" | "cancelled" | "timedOut" | "busy" | "failed"

export interface WindowBoundsHint {
  bx?: number
  by?: number
  bw?: number
  bh?: number
}

export interface CaptureOptions extends WindowBoundsHint {
  hideWindow?: boolean
  directClipboard?: boolean
}

export interface CaptureResult {
  kind: CaptureKind
  base64: string
  text: string
  directReady?: boolean
  focusedWindow?: boolean
  hwnd?: string
}

export interface PreparePasteResult {
  ok: boolean
  focusedWindow: boolean
  hwnd: string
}

export interface SendPasteResult {
  ok: boolean
  reason: string
}

const REGION_TIMEOUT_MS = 60_000
const POLL_MS = 30
const HELPER_READY_TIMEOUT_MS = 6_000
const READY_FINAL_CHECK_MS = 200
const COPY_TIMEOUT_MS = 10_000
const MAX_CAPTURE_BYTES = 40 * 1024 * 1024
const CAPTURE_JPEG_QUALITY = 90
const RUNTIME_DIR_NAME = "screenshot-for-opencode-desktop"
const SNIP_ARG_WIN10 = "/clip"
const LAUNCHER_WIN11 = "explorer.exe"
const SNIP_PROTOCOL_WIN11 = "ms-screenclip:"

const RUN_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`
let capturing = false

function powershellPath(): string {
  const root = process.env.SystemRoot
  return root
    ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe"
}

function runtimeDir(): string {
  const dir = path.join(os.tmpdir(), RUNTIME_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function instancePath(name: string): string {
  const dot = name.lastIndexOf(".")
  const stamped = dot > 0 ? `${name.slice(0, dot)}-${RUN_ID}${name.slice(dot)}` : `${name}-${RUN_ID}`
  return path.join(runtimeDir(), stamped)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function psEscape(p: string): string {
  return p.replace(/'/g, "''")
}

function sanitizeBounds(bounds?: WindowBoundsHint): [number, number, number, number] {
  const x = typeof bounds?.bx === "number" && Number.isFinite(bounds.bx) ? Math.round(bounds.bx) : 0
  const y = typeof bounds?.by === "number" && Number.isFinite(bounds.by) ? Math.round(bounds.by) : 0
  const w = typeof bounds?.bw === "number" && Number.isFinite(bounds.bw) ? Math.round(bounds.bw) : 0
  const h = typeof bounds?.bh === "number" && Number.isFinite(bounds.bh) ? Math.round(bounds.bh) : 0
  return [x, y, w, h]
}

function readCaptureBuffer(filePath: string): Buffer | "too-large" | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    if (stat.size > MAX_CAPTURE_BYTES) return "too-large"
    return fs.readFileSync(filePath)
  } catch {
    return null
  }
}

async function captureRegionPowerShellFallback(hideWindow: boolean): Promise<CaptureResult> {
  const messages = MSG[lang()]
  const ps = powershellPath()
  const imagePath = instancePath("screenshot-image.jpg")
  const helperPath = instancePath(TEMP_FILES.helper)
  const readyPath = instancePath(TEMP_FILES.helperReady)
  const keysDllPath = path.join(runtimeDir(), TEMP_FILES.keysDll)
  const keysStemPath = path.join(runtimeDir(), TEMP_FILES.keysStem)

  let helper: child.ChildProcess | null = null
  let tool: child.ChildProcess | null = null
  let spawnError: Error | null = null
  let whichFailed: "helper" | "tool" | null = null

  const stopProc = (proc: child.ChildProcess | null) => {
    try {
      if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill()
    } catch {}
  }

  try {
    for (const p of [imagePath, `${imagePath}.part`, readyPath]) {
      try {
        fs.unlinkSync(p)
      } catch {}
    }

    const helperScript = [
      `$dll = '${psEscape(keysDllPath)}'`,
      "if (-not (Test-Path -LiteralPath $dll)) {",
      "  try {",
      `    $cs = '${psEscape(keysStemPath)}-' + $PID + '.cs'`,
      `    $tmp = '${psEscape(keysStemPath)}-' + $PID + '.dll'`,
      "    $csc = Join-Path $env:WINDIR 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'",
      "    @'",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public class OcShotKeys {",
      '  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);',
      '  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();',
      "}",
      "'@ | Set-Content -LiteralPath $cs -Encoding ASCII",
      "    & $csc /nologo /target:library /out:$tmp $cs | Out-Null",
      "    Remove-Item -LiteralPath $cs -Force -ErrorAction SilentlyContinue",
      "    Move-Item -LiteralPath $tmp -Destination $dll -Force",
      "  } catch {}",
      "}",
      "try { Add-Type -Path $dll -ErrorAction Stop } catch {",
      `  Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey); [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();' -Name OcShotKeys`,
      "}",
      "if (-not ('OcShotKeys' -as [type])) { exit 13 }",
      "$RB = 0x02; $ESC = 0x1B",
      "[void][OcShotKeys]::GetAsyncKeyState($RB)",
      "[void][OcShotKeys]::GetAsyncKeyState($ESC)",
      "$base = [OcShotKeys]::GetClipboardSequenceNumber()",
      `$ready = '${psEscape(readyPath)}'`,
      "try { Set-Content -LiteralPath $ready -Value $base -Encoding ASCII } catch {}",
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      `$path = '${psEscape(imagePath)}'`,
      "$part = $path + '.part'",
      `$maxDim = ${MAX_IMAGE_DIM}`,
      `$quality = [long]${CAPTURE_JPEG_QUALITY}`,
      "function Save-Shot($img) {",
      "  $w = $img.Width; $h = $img.Height",
      "  if ($w -gt $maxDim -or $h -gt $maxDim) {",
      "    if ($w -ge $h) { $nw = $maxDim; $nh = [Math]::Max(1, [int][Math]::Round($h * $maxDim / [double]$w)) }",
      "    else { $nh = $maxDim; $nw = [Math]::Max(1, [int][Math]::Round($w * $maxDim / [double]$h)) }",
      "  } else { $nw = $w; $nh = $h }",
      "  $flat = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)",
      "  $g = [System.Drawing.Graphics]::FromImage($flat)",
      "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
      "  $g.Clear([System.Drawing.Color]::White)",
      "  $g.DrawImage($img, 0, 0, $nw, $nh)",
      "  $g.Dispose()",
      "  $img.Dispose()",
      "  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
      "  if ($codec) {",
      "    $enc = New-Object System.Drawing.Imaging.EncoderParameters(1)",
      "    $enc.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)",
      "    $flat.Save($part, $codec, $enc)",
      "    $enc.Dispose()",
      "  } else {",
      "    $flat.Save($part, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
      "  }",
      "  $flat.Dispose()",
      "  Move-Item -LiteralPath $part -Destination $path -Force",
      "  exit 12",
      "}",
      "$start = Get-Date",
      `while (((Get-Date) - $start).TotalMilliseconds -lt ${REGION_TIMEOUT_MS}) {`,
      "  if (((([OcShotKeys]::GetAsyncKeyState($RB) -band 0x8001) -ne 0) -or (([OcShotKeys]::GetAsyncKeyState($ESC) -band 0x8001) -ne 0))) {",
      "    exit 11",
      "  }",
      "  if (([OcShotKeys]::GetClipboardSequenceNumber()) -ne $base) {",
      "    $now = [OcShotKeys]::GetClipboardSequenceNumber()",
      "    $noImage = $false",
      "    try {",
      "      if ([System.Windows.Forms.Clipboard]::ContainsImage()) {",
      "        $img = [System.Windows.Forms.Clipboard]::GetImage()",
      "        if ($img) { Save-Shot $img }",
      "      } else { $noImage = $true }",
      "    } catch {}",
      "    if ($noImage) { $base = $now }",
      "  }",
      `  Start-Sleep -Milliseconds ${POLL_MS}`,
      "}",
      "exit 0",
    ].join("\r\n")

    fs.writeFileSync(helperPath, `\uFEFF${helperScript}`, "utf8")

    helper = child.spawn(
      ps,
      ["-STA", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperPath],
      { windowsHide: true, stdio: "ignore" },
    )
    helper.on("error", (err) => {
      spawnError = spawnError ?? err
      whichFailed = whichFailed ?? "helper"
    })

    const readyDeadline = Date.now() + HELPER_READY_TIMEOUT_MS
    const helperAlive = () => !!helper && helper.exitCode === null && helper.signalCode === null
    while (Date.now() < readyDeadline && helperAlive() && !spawnError && !fs.existsSync(readyPath)) {
      await sleep(POLL_MS)
    }
    if (!helperAlive() && !fs.existsSync(readyPath)) {
      return { kind: "failed", base64: "", text: messages.helperFailed }
    }
    if (!spawnError && !fs.existsSync(readyPath)) await sleep(READY_FINAL_CHECK_MS)

    void hideWindow
    const win11 = isWin11()
    tool = child.spawn(
      win11 ? LAUNCHER_WIN11 : snipTool(),
      win11 ? [SNIP_PROTOCOL_WIN11] : [SNIP_ARG_WIN10],
      { windowsHide: win11, stdio: "ignore" },
    )
    tool.on("error", (err) => {
      spawnError = spawnError ?? err
      whichFailed = whichFailed ?? "tool"
    })

    const deadline = Date.now() + REGION_TIMEOUT_MS
    while (Date.now() < deadline && !spawnError) {
      if (fs.existsSync(imagePath)) break
      if (!helperAlive()) break
      await sleep(POLL_MS)
    }

    if (spawnError) {
      return {
        kind: "failed",
        base64: "",
        text: whichFailed === "tool" ? messages.toolMissing : messages.helperFailed,
      }
    }

    if (fs.existsSync(imagePath)) {
      const buf = readCaptureBuffer(imagePath)
      if (buf === "too-large") return { kind: "failed", base64: "", text: messages.captureTooLarge }
      if (!buf) return { kind: "failed", base64: "", text: messages.captureUnreadable }
      if (buf.length === 0) return { kind: "failed", base64: "", text: messages.emptyImage }
      return { kind: "ok", base64: buf.toString("base64"), text: messages.regionOk }
    }

    const code = helper.exitCode
    if (code === 11) return { kind: "cancelled", base64: "", text: messages.cancelled }
    if (code === 13) return { kind: "failed", base64: "", text: messages.helperFailed }
    if (Date.now() >= deadline) return { kind: "timedOut", base64: "", text: messages.timedOut }
    return { kind: "cancelled", base64: "", text: messages.cancelled }
  } finally {
    stopProc(helper)
    stopProc(tool)
    for (const p of [imagePath, `${imagePath}.part`, readyPath, helperPath]) {
      try {
        fs.unlinkSync(p)
      } catch {}
    }
  }
}

export async function captureRegion(options?: CaptureOptions | boolean): Promise<CaptureResult> {
  const opts: CaptureOptions = typeof options === "boolean" ? { hideWindow: options } : (options ?? {})
  const hideWindow = Boolean(opts.hideWindow)
  const directClipboard = Boolean(opts.directClipboard)
  const messages = MSG[lang()]
  if (capturing) {
    return { kind: "busy", base64: "", text: messages.busy }
  }
  if (!isWindows()) {
    return { kind: "failed", base64: "", text: messages.unsupported }
  }

  const imagePath = instancePath("screenshot-image.jpg")
  const [bx, by, bw, bh] = sanitizeBounds(opts)

  capturing = true
  try {
    for (const p of [imagePath, `${imagePath}.part`]) {
      try {
        fs.unlinkSync(p)
      } catch {}
    }

    const launchMode = isWin11() ? "win11" : "win10"
    const exe = snipTool()
    const cmd = [
      "CAPTURE",
      imagePath,
      String(MAX_IMAGE_DIM),
      String(CAPTURE_JPEG_QUALITY),
      String(REGION_TIMEOUT_MS),
      hideWindow ? "1" : "0",
      directClipboard ? "1" : "0",
      String(bx),
      String(by),
      String(bw),
      String(bh),
      launchMode,
      exe,
    ].join("\t")

    const reply = await runNativeHelper(cmd, REGION_TIMEOUT_MS + 5_000)
    if (reply === null) {
      return await captureRegionPowerShellFallback(hideWindow)
    }

    const parts = reply.split("\t")
    if (parts[0] === "CANCELLED") {
      return { kind: "cancelled", base64: "", text: messages.cancelled }
    }
    if (parts[0] === "TIMEOUT") {
      return { kind: "timedOut", base64: "", text: messages.timedOut }
    }
    if (parts[0] === "ERR") {
      if (parts[1] === "TOOL_LAUNCH") {
        return { kind: "failed", base64: "", text: messages.toolMissing }
      }
      return { kind: "failed", base64: "", text: messages.helperFailed }
    }
    if (parts[0] === "OK") {
      const mode = parts[1]
      const focusedWindow = parts[2] === "1"
      const hwnd = parts[3] || "0"
      if (mode === "DIRECT") {
        return {
          kind: "ok",
          base64: "",
          text: messages.regionOk,
          directReady: true,
          focusedWindow,
          hwnd,
        }
      }
      const buf = readCaptureBuffer(imagePath)
      if (buf === "too-large") return { kind: "failed", base64: "", text: messages.captureTooLarge }
      if (!buf) return { kind: "failed", base64: "", text: messages.captureUnreadable }
      if (buf.length === 0) return { kind: "failed", base64: "", text: messages.emptyImage }
      return {
        kind: "ok",
        base64: buf.toString("base64"),
        text: messages.regionOk,
        directReady: false,
        focusedWindow,
        hwnd,
      }
    }

    return { kind: "failed", base64: "", text: messages.helperFailed }
  } finally {
    for (const p of [imagePath, `${imagePath}.part`]) {
      try {
        fs.unlinkSync(p)
      } catch {}
    }
    capturing = false
  }
}

function decodeDataUrl(dataUrl: string): { ext: string; bytes: Buffer } | null {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl).trim())
  if (!match) return null
  const ext = match[1] === "jpeg" || match[1] === "jpg" ? "jpg" : match[1]
  const bytes = Buffer.from(match[2], "base64")
  if (bytes.length === 0 || bytes.length > MAX_CAPTURE_BYTES) return null
  return { ext, bytes }
}

async function copyFilePowerShellFallback(file: string): Promise<boolean> {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$img = [System.Drawing.Image]::FromFile('${psEscape(file)}')`,
    "[System.Windows.Forms.Clipboard]::SetImage($img)",
    "$img.Dispose()",
  ].join("; ")

  return await new Promise<boolean>((resolve) => {
    const proc = child.spawn(powershellPath(), ["-STA", "-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      stdio: "ignore",
    })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {}
      finish(false)
    }, COPY_TIMEOUT_MS)
    proc.on("error", () => finish(false))
    proc.on("close", (code) => finish((code ?? 1) === 0))
  })
}

export async function copyImageToClipboard(dataUrl: string): Promise<boolean> {
  if (!isWindows()) return false
  const decoded = decodeDataUrl(dataUrl)
  if (!decoded) return false

  const file = path.join(
    runtimeDir(),
    `${TEMP_FILES.copyStem}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.${decoded.ext}`,
  )
  try {
    fs.writeFileSync(file, decoded.bytes)
    const reply = await runNativeHelper(`COPY\t${file}`, COPY_TIMEOUT_MS)
    if (reply !== null) {
      return reply === "OK"
    }
    return await copyFilePowerShellFallback(file)
  } catch {
    return false
  } finally {
    try {
      fs.unlinkSync(file)
    } catch {}
  }
}

export async function preparePasteToDesktop(
  input?: WindowBoundsHint & { dataUrl?: string },
): Promise<PreparePasteResult> {
  if (!isWindows()) return { ok: false, focusedWindow: false, hwnd: "0" }
  const [bx, by, bw, bh] = sanitizeBounds(input)

  let tempFile: string | null = null
  try {
    if (input?.dataUrl) {
      const decoded = decodeDataUrl(input.dataUrl)
      if (!decoded) return { ok: false, focusedWindow: false, hwnd: "0" }
      tempFile = path.join(
        runtimeDir(),
        `${TEMP_FILES.copyStem}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.${decoded.ext}`,
      )
      fs.writeFileSync(tempFile, decoded.bytes)
    }

    const reply = await runNativeHelper(
      ["PREPARE_PASTE", tempFile ?? "-", String(bx), String(by), String(bw), String(bh)].join("\t"),
      COPY_TIMEOUT_MS,
    )
    if (reply === null) {
      if (tempFile) {
        const copied = await copyFilePowerShellFallback(tempFile)
        return { ok: copied, focusedWindow: false, hwnd: "0" }
      }
      return { ok: true, focusedWindow: false, hwnd: "0" }
    }

    const parts = reply.split("\t")
    if (parts[0] === "OK") {
      return {
        ok: true,
        focusedWindow: parts[1] === "1",
        hwnd: parts[2] || "0",
      }
    }
    return { ok: false, focusedWindow: false, hwnd: "0" }
  } catch {
    return { ok: false, focusedWindow: false, hwnd: "0" }
  } finally {
    if (tempFile) {
      try {
        fs.unlinkSync(tempFile)
      } catch {}
    }
  }
}

export async function sendPasteToDesktop(
  input?: WindowBoundsHint & { hwnd?: string },
): Promise<SendPasteResult> {
  if (!isWindows()) return { ok: false, reason: "unsupported" }
  const [bx, by, bw, bh] = sanitizeBounds(input)
  const hwnd = input?.hwnd && /^[0-9A-Fa-f]+$/.test(input.hwnd) ? input.hwnd : "0"

  const reply = await runNativeHelper(
    ["SEND_PASTE", hwnd, String(bx), String(by), String(bw), String(bh)].join("\t"),
    4_000,
  )
  if (reply === null) {
    return { ok: false, reason: "helper_unavailable" }
  }
  const parts = reply.split("\t")
  if (parts[0] === "OK") {
    return { ok: true, reason: "sent" }
  }
  return { ok: false, reason: parts[1] || "failed" }
}

export async function pasteClipboardToDesktop(): Promise<boolean> {
  const prep = await preparePasteToDesktop({})
  if (!prep.ok || !prep.focusedWindow) return false
  const sent = await sendPasteToDesktop({ hwnd: prep.hwnd })
  return sent.ok
}

export function saveTempImage(dataUrl: string): string {
  const decoded = decodeDataUrl(dataUrl)
  if (!decoded) return ""
  const now = new Date()
  const pad = (v: number) => String(v).padStart(2, "0")
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const target = path.join(runtimeDir(), `screenshot-${stamp}-${crypto.randomBytes(2).toString("hex")}.${decoded.ext}`)
  fs.writeFileSync(target, decoded.bytes)
  return target
}

export function readSettingsJson(): string {
  return JSON.stringify(readShotSettings())
}

export function writeSettingsJson(patchJson: string): string {
  const patch = JSON.parse(patchJson) as Partial<ShotSettings>
  return JSON.stringify(writeShotSettings(patch))
}
