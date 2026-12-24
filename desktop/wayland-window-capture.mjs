import { spawn } from 'node:child_process'

const maximumWindows = 4
const maximumWidth = 1920
const maximumHeight = 1080
// How the pointer shows in a shared window (Settings › Calls). The helper
// exits 3, before any system dialog, when the pointer is to be left out and
// the desktop cannot leave it out.
const pointerChoices = new Set(['shown', 'larger', 'hidden'])
const pointerCannotBeHidden = 3

/** Starts only when Electron receives a display request with a user gesture.
 * Each helper owns one consent session and produces one framed RGBA picture
 * at a time. Reading the next picture waits for the renderer's acknowledgement. */
export class WaylandWindowCapture {
  #requests = new Map()
  #armed

  constructor(executable, start = spawn) {
    this.executable = executable
    this.start = start
  }

  arm(lease, frame, current, send, pointer) {
    if (!pointerChoices.has(pointer) || this.#armed || this.#requests.has(lease) || this.#requests.size >= maximumWindows) return false
    const request = { lease, frame, current, send, pointer }
    this.#requests.set(lease, request)
    this.#armed = request
    return true
  }

  consume(frame) {
    const request = this.#armed
    if (!request || frame !== request.frame || !request.current()) return false
    this.#armed = undefined
    try {
      const helper = this.start(this.executable, [`--pointer=${request.pointer}`], { stdio: ['ignore', 'pipe', 'ignore'] })
      request.helper = helper
      helper.once('error', () => this.#finish(request, 'The window capture helper could not start.'))
      helper.once('exit', code => this.#finish(request, code === 0 || request.delivered ? null
        : code === pointerCannotBeHidden
          ? 'Your desktop can’t leave the pointer out of a shared window. To share a window, choose to show the pointer in Settings › Calls.'
          : 'Linux could not start sharing the selected window.'))
      const pump = () => this.#pump(request)
      request.pump = pump
      helper.stdout.on('readable', pump)
      helper.stdout.once('error', () => this.#finish(request, 'Window capture ended unexpectedly.'))
    } catch {
      this.#finish(request, 'The window capture helper could not start.')
    }
    return true
  }

  acknowledge(lease, frame) {
    const request = this.#requests.get(lease)
    if (!request || request.frame !== frame || !request.waiting) return
    request.waiting = false
    request.pump()
  }

  stop(lease, frame) {
    const request = this.#requests.get(lease)
    if (request && request.frame === frame) this.#finish(request, null)
  }

  disarmIfUnused(lease, frame) {
    const request = this.#armed
    if (!request || request.lease !== lease || request.frame !== frame) return false
    this.#finish(request, 'Click Share windows again to reopen the system picker.')
    return true
  }

  stopAll() {
    for (const request of this.#requests.values()) this.#finish(request, null)
  }

  #pump(request) {
    if (this.#requests.get(request.lease) !== request) return
    if (!request.current()) { this.#finish(request, null); return }
    if (request.waiting) return
    const stdout = request.helper.stdout
    if (!request.header) {
      const bytes = stdout.read(8)
      if (!bytes) return
      if (bytes.length !== 8) return this.#finish(request, 'Window capture ended unexpectedly.')
      const width = bytes.readUInt32LE(0)
      const height = bytes.readUInt32LE(4)
      if (width < 1 || width > maximumWidth || height < 1 || height > maximumHeight)
        return this.#finish(request, 'Linux returned an invalid window frame.')
      request.header = { width, height }
    }
    const { width, height } = request.header
    const size = width * height * 4
    const rgba = stdout.read(size)
    if (!rgba) return
    if (rgba.length !== size) return this.#finish(request, 'Window capture ended unexpectedly.')
    request.header = undefined
    request.waiting = true
    request.delivered = true
    if (!request.send({ width, height, rgba })) this.#finish(request, null)
  }

  #finish(request, error) {
    if (this.#requests.get(request.lease) !== request) return
    this.#requests.delete(request.lease)
    if (this.#armed === request) this.#armed = undefined
    request.helper?.stdout.destroy()
    request.helper?.kill()
    if (request.current()) request.send({ error })
  }
}
