// Settings for this plugin. The path is part of the contract: it is the one the
// README documents, and moving it would silently reset every existing install.
//
// Node is fetched lazily: this module is part of the bundle the window evaluates,
// where a `node:*` import resolves to an inert proxy that swallows every call
// instead of throwing. Only the main process calls these functions, so nothing
// touches node at load time; the guard below covers a process that has no
// `require` at all, which the window does have (it just returns proxies).

export type ShotSettings = {
  hideWindow: boolean
  sendMode: "edit" | "direct"
  hotkey: string
  language: "en" | "zh"
}

export const DEFAULTS: ShotSettings = { hideWindow: true, sendMode: "edit", hotkey: "", language: "en" }

type NodeApis = {
  crypto: typeof import("node:crypto")
  fs: typeof import("node:fs")
  os: typeof import("node:os")
  path: typeof import("node:path")
}

declare const require: ((id: string) => unknown) | undefined

let cached: NodeApis | null = null
let tempSeq = 0

function node(): NodeApis {
  if (cached) return cached
  const req = typeof require === "function" ? require : undefined
  if (!req) throw new Error("node api unavailable in this process")
  cached = {
    crypto: req("node:crypto") as NodeApis["crypto"],
    fs: req("node:fs") as NodeApis["fs"],
    os: req("node:os") as NodeApis["os"],
    path: req("node:path") as NodeApis["path"],
  }
  return cached
}

function sleepSyncShort(ms: number): void {
  const end = Date.now() + ms
  while (Date.now() < end) {
    // brief spin for Windows EPERM/EBUSY/EACCES rename retry
  }
}

/** Build a collision-resistant sibling temp path (pid + timestamp + seq + random hex). */
export function makeTempSettingsPath(target: string): string {
  const rand = node().crypto.randomBytes(4).toString("hex")
  tempSeq = (tempSeq + 1) >>> 0
  return `${target}.${process.pid}-${Date.now()}-${tempSeq}-${rand}.tmp`
}

/**
 * The plugin's only persistent state. `language` is the single source of truth
 * for both halves: the window reads it through the Ipc settings calls, the main
 * process through lang() in capture.ts. A first run, or a file that cannot be
 * parsed, lands on the defaults.
 */
export function settingsPath(): string {
  const { os, path } = node()
  return path.join(os.homedir(), ".config", "opencode", "oc-screenshot-settings.json")
}

function normalize(raw: Partial<ShotSettings> | null | undefined): ShotSettings {
  const value = raw ?? {}
  return {
    hideWindow: value.hideWindow !== false,
    sendMode: value.sendMode === "direct" ? "direct" : "edit",
    hotkey: typeof value.hotkey === "string" ? value.hotkey : "",
    language: String(value.language ?? "").trim().toLowerCase() === "zh" ? "zh" : "en",
  }
}

export function readShotSettings(target: string = settingsPath()): ShotSettings {
  try {
    const text = node().fs.readFileSync(target, "utf8").replace(/^\uFEFF/, "")
    return normalize(JSON.parse(text) as Partial<ShotSettings>)
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeShotSettings(patch: Partial<ShotSettings>, target: string = settingsPath()): ShotSettings {
  const next = normalize({ ...readShotSettings(target), ...patch })
  const { fs, path } = node()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  // Write to a unique sibling and rename: a crash mid-write would otherwise
  // leave half a JSON file behind, and readShotSettings would quietly fall back
  // to defaults, losing the hotkey the user just bound.
  const temp = makeTempSettingsPath(target)
  const payload = JSON.stringify(next, null, 2)
  try {
    fs.writeFileSync(temp, payload, "utf8")
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, target)
        break
      } catch (err) {
        const code = String((err as { code?: unknown })?.code ?? "")
        const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES"
        if (retryable && attempt < 3) {
          sleepSyncShort(15 * (attempt + 1))
          continue
        }
        throw err
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(temp)
    } catch {}
    throw err
  }
  return next
}
