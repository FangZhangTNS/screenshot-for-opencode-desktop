import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Provide CommonJS require for the lazy node() loader when tests run as ESM.
;(globalThis as Record<string, unknown>).require = createRequire(import.meta.url)

import { DEFAULTS, makeTempSettingsPath, readShotSettings, writeShotSettings } from "../src/screenshot/settings"

test("makeTempSettingsPath produces distinct paths within the same millisecond", () => {
  const base = join(tmpdir(), "oc-screenshot-settings.json")
  const names = new Set<string>()
  for (let i = 0; i < 32; i++) names.add(makeTempSettingsPath(base))
  assert.equal(names.size, 32)
})

test("writeShotSettings auto-creates missing parent directories and round-trips", () => {
  const root = mkdtempSync(join(tmpdir(), "shot-settings-test-"))
  try {
    const target = join(root, "nested", "dir", "oc-screenshot-settings.json")
    assert.deepEqual(readShotSettings(target), DEFAULTS)

    const written = writeShotSettings({ hotkey: "Ctrl+Shift+S", language: "zh", sendMode: "direct" }, target)
    assert.deepEqual(written, {
      hideWindow: true,
      sendMode: "direct",
      hotkey: "Ctrl+Shift+S",
      language: "zh",
    })
    assert.deepEqual(readShotSettings(target), written)
    // No leftover .tmp files
    const siblings = readdirSync(join(root, "nested", "dir"))
    assert.deepEqual(siblings, ["oc-screenshot-settings.json"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("writeShotSettings cleans up temp file when rename fails", () => {
  const root = mkdtempSync(join(tmpdir(), "shot-settings-err-"))
  try {
    // Making target a non-empty directory forces renameSync to fail cleanly
    const target = join(root, "oc-screenshot-settings.json")
    mkdirSync(target)
    mkdirSync(join(target, "child"))
    assert.throws(() => writeShotSettings({ hotkey: "F9" }, target))
    const leftoverTmp = readdirSync(root).filter((n) => n.endsWith(".tmp"))
    assert.deepEqual(leftoverTmp, [])
    assert.equal(existsSync(target), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
