import { openShotEditor } from "./shot-editor"

type Payload = { dataUrl: string; labels: Record<string, string> }

type Bridge = {
  save: (dataUrl: string) => Promise<string>
  copy: (dataUrl: string) => Promise<boolean>
}

declare global {
  interface Window {
    __shotRun?: (payload: Payload) => Promise<string | null>
    __shotCanClose?: () => boolean
    shotBridge?: Bridge
    opencode?: {
      postMessage: (payload: unknown) => void
    }
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"))
    reader.readAsDataURL(blob)
  })
}

const pendingReplies = new Map<string, (value: unknown) => void>()
const outbox: unknown[] = []
let bridgePoll: number | null = null
let reqSeq = 0
let startedNonce = ""

function flushOutbox() {
  const send = window.opencode?.postMessage
  if (typeof send !== "function") return
  while (outbox.length > 0) {
    send(outbox.shift())
  }
  if (bridgePoll !== null) {
    clearInterval(bridgePoll)
    bridgePoll = null
  }
}

function postToHost(payload: unknown) {
  const send = window.opencode?.postMessage
  if (typeof send === "function") {
    flushOutbox()
    send(payload)
    return
  }
  outbox.push(payload)
  if (bridgePoll === null) {
    bridgePoll = window.setInterval(flushOutbox, 25)
  }
}

function requestHost<T>(type: "save" | "copy", dataUrl: string): Promise<T> {
  return new Promise<T>((resolve) => {
    const reqId = `req_${++reqSeq}_${Date.now()}`
    pendingReplies.set(reqId, (val) => resolve(val as T))
    postToHost({ type, reqId, dataUrl })
  })
}

async function runEditor(payload: Payload): Promise<string | null> {
  const response = await fetch(payload.dataUrl)
  const blob = await response.blob()
  const file = new File([blob], "screenshot.jpg", { type: blob.type || "image/jpeg" })
  const bridge = window.shotBridge
  const edited = await openShotEditor(file, {
    t: (key) => payload.labels[key] ?? key,
    framed: true,
    save: (value) => (bridge ? bridge.save(value) : requestHost<string>("save", value)),
    copy: (value) => (bridge ? bridge.copy(value) : requestHost<boolean>("copy", value)),
  })
  if (!edited) return null
  return await blobToDataUrl(edited)
}

window.__shotRun = runEditor

window.addEventListener("opencode:message", (event: Event) => {
  const detail = (event as CustomEvent<Record<string, unknown>>).detail
  if (!detail || typeof detail !== "object") return
  if (detail.type === "reply" && typeof detail.reqId === "string") {
    const fn = pendingReplies.get(detail.reqId)
    if (fn) {
      pendingReplies.delete(detail.reqId)
      fn(detail.result)
    }
    return
  }
  if (detail.type === "run" && typeof detail.dataUrl === "string" && detail.labels && typeof detail.labels === "object") {
    const nonce = typeof detail.nonce === "string" ? detail.nonce : ""
    if (nonce && nonce === startedNonce) return
    startedNonce = nonce || String(Date.now())
    void runEditor({
      dataUrl: detail.dataUrl,
      labels: detail.labels as Record<string, string>,
    })
      .then((result) => {
        postToHost(result ? { type: "done", dataUrl: result } : { type: "cancelled" })
      })
      .catch((err) => {
        postToHost({ type: "error", message: String(err) })
      })
  }
})

postToHost({ type: "ready" })
const readyRetry = window.setInterval(() => {
  if (startedNonce) {
    clearInterval(readyRetry)
    return
  }
  if (typeof window.opencode?.postMessage === "function") {
    window.opencode.postMessage({ type: "ready" })
  }
}, 30)
