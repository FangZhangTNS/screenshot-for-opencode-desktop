import { Rpc } from "@opencode/plugin"

export const ScreenshotRpc = Rpc.define({
  id: "screenshot-for-opencode-desktop",
  methods: {
    region: {
      input: {
        type: "object",
        properties: {
          hideWindow: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          kind: { type: "string" },
          base64: { type: "string" },
          text: { type: "string" },
        },
        required: ["kind", "base64", "text"],
        additionalProperties: false,
      },
    },
    readSettings: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { json: { type: "string" } },
        required: ["json"],
        additionalProperties: false,
      },
    },
    writeSettings: {
      input: {
        type: "object",
        properties: { patch: { type: "string" } },
        required: ["patch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { json: { type: "string" } },
        required: ["json"],
        additionalProperties: false,
      },
    },
    copyImage: {
      input: {
        type: "object",
        properties: { dataUrl: { type: "string" } },
        required: ["dataUrl"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    pasteToDesktop: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    saveTemp: {
      input: {
        type: "object",
        properties: { dataUrl: { type: "string" } },
        required: ["dataUrl"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
