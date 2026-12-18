import * as child from "node:child_process"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isWin11, isWindows, lang, MAX_IMAGE_DIM, MSG, snipTool, TEMP_FILES } from "./screenshot/capture"
import { readShotSettings, type ShotSettings, writeShotSettings } from "./screenshot/settings"

export type CaptureKind = "ok" | "cancelled" | "timedOut" | "busy" | "failed"

export interface CaptureResult {
  kind: CaptureKind
  base64: string
  text: string
}

const REGION_TIMEOUT_MS = 60_000
const POLL_MS = 60
const HELPER_READY_TIMEOUT_MS = 6_000
const READY_FINAL_CHECK_MS = 250
const COPY_TIMEOUT_MS = 15_000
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

function runDesktopWindowAction(action: "minimize" | "restore"): Promise<void> {
  if (!isWindows()) return Promise.resolve()
  const script =
    action === "minimize"
      ? [
          "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);' -Name OcShotWin -Namespace OcShot -ErrorAction SilentlyContinue",
          "Get-Process opencode-desktop -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object { [void][OcShot.OcShotWin]::ShowWindow($_.MainWindowHandle, 6) }",
        ].join("; ")
      : [
          "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);' -Name OcShotWin2 -Namespace OcShot -ErrorAction SilentlyContinue",
          "Get-Process opencode-desktop -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object { [void][OcShot.OcShotWin2]::ShowWindow($_.MainWindowHandle, 9); [void][OcShot.OcShotWin2]::SetForegroundWindow($_.MainWindowHandle) }",
        ].join("; ")
  return new Promise((resolve) => {
    const proc = child.spawn(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      stdio: "ignore",
    })
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {}
      resolve()
    }, 3000)
    proc.on("error", () => {
      clearTimeout(timer)
      resolve()
    })
    proc.on("close", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export async function captureRegion(hideWindow = false): Promise<CaptureResult> {
  const messages = MSG[lang()]
  if (capturing) {
    return { kind: "busy", base64: "", text: messages.busy }
  }
  if (!isWindows()) {
    return { kind: "failed", base64: "", text: messages.unsupported }
  }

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

  capturing = true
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
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperPath],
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

    if (hideWindow) {
      await runDesktopWindowAction("minimize")
      await sleep(220)
    }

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
      return {
        kind: "ok",
        base64: buf.toString("base64"),
        text: messages.regionOk,
      }
    }

    const code = helper.exitCode
    if (code === 11) return { kind: "cancelled", base64: "", text: messages.cancelled }
    if (code === 13) return { kind: "failed", base64: "", text: messages.helperFailed }
    if (Date.now() >= deadline) return { kind: "timedOut", base64: "", text: messages.timedOut }
    return { kind: "cancelled", base64: "", text: messages.cancelled }
  } finally {
    stopProc(helper)
    stopProc(tool)
    if (hideWindow) {
      await runDesktopWindowAction("restore")
    }
    for (const p of [imagePath, `${imagePath}.part`, readyPath, helperPath]) {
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

export async function copyImageToClipboard(dataUrl: string): Promise<boolean> {
  if (!isWindows()) return false
  const decoded = decodeDataUrl(dataUrl)
  if (!decoded) return false

  const file = path.join(runtimeDir(), `${TEMP_FILES.copyStem}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.${decoded.ext}`)
  try {
    fs.writeFileSync(file, decoded.bytes)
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
  } catch {
    return false
  } finally {
    try {
      fs.unlinkSync(file)
    } catch {}
  }
}

export async function pasteClipboardToDesktop(): Promise<boolean> {
  if (!isWindows()) return false
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);' -Name OcShotPaste -Namespace OcShot -ErrorAction SilentlyContinue",
    "$p = Get-Process opencode-desktop -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1",
    "if (-not $p) { exit 1 }",
    "[void][OcShot.OcShotPaste]::ShowWindow($p.MainWindowHandle, 9)",
    "[void][OcShot.OcShotPaste]::SetForegroundWindow($p.MainWindowHandle)",
    "Start-Sleep -Milliseconds 150",
    "[System.Windows.Forms.SendKeys]::SendWait('^v')",
  ].join("; ")
  return new Promise<boolean>((resolve) => {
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
    }, 4000)
    proc.on("error", () => finish(false))
    proc.on("close", (code) => finish((code ?? 1) === 0))
  })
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
