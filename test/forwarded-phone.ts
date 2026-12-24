import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACKAGE = 'dev.forgesworn.kithmoot.callprobe'

/** What the phone says about itself twice a second. `received` counts up, by
 * the first letters of a device's key and what it sends: milliseconds of sound
 * that could be heard, or pictures drawn. */
export interface PhoneRow { at: number; out: boolean; notice: string; connected: number; others: number; routes: string[]; received: Record<string, number> }

/** A phone in a disposable emulator on this computer, taking part with the
 * app's own call code. The Android repository's `check-rtp-emulator.py` boots
 * it, installs the probe build and gives its serial in ANDROID_SERIAL. */
export function androidPhone(link: string, node: { port: number; certificate: string }) {
  const serial = process.env.ANDROID_SERIAL ?? ''
  if (!/^emulator-[0-9]+$/.test(serial)) throw Error('Select the dedicated disposable emulator')
  const adb = (...args: string[]) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
  if (adb('shell', 'getprop', 'ro.kernel.qemu') !== '1' || !adb('shell', 'pm', 'path', PACKAGE + '.test').startsWith('package:')) throw Error('Expected the disposable probe build')
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-phone-')), config = join(directory, 'phone.json'), shared = '/data/local/tmp/kithmoot-forwarded-phone.json'
  const files = `/data/user/0/${PACKAGE}/files`
  try {
    writeFileSync(config, JSON.stringify({ browserLink: link, ...node }), { mode: 0o600 })
    adb('push', config, shared)
    adb('shell', 'run-as', PACKAGE, 'mkdir', '-p', 'files')
    adb('shell', 'run-as', PACKAGE, 'cp', shared, 'files/forwarded-phone.json')
  } finally { rmSync(directory, { recursive: true, force: true }); try { adb('shell', 'rm', '-f', shared) } catch { /* The emulator is disposable. */ } }
  const child = spawn('adb', ['-s', serial, 'shell', 'am', 'instrument', '-w', '-r', '-e', 'class', 'dev.forgesworn.kithmoot.node.ForwardedNodeCallTest',
    '-e', 'nodeConfig', files + '/forwarded-phone.json', PACKAGE + '.test/androidx.test.runner.AndroidJUnitRunner'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let text = '', rest = '', row: PhoneRow | undefined
  const stages: string[] = []
  child.stdout.on('data', chunk => {
    const lines = (rest + String(chunk)).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      const found = /^INSTRUMENTATION_STATUS: phone=(\{.*\})\s*$/.exec(line)
      if (!found) { if (!line.startsWith('INSTRUMENTATION_STATUS') && text.length < 200_000) text += line + '\n'; continue }
      const value = JSON.parse(found[1]!)
      if (value.stage) stages.push(value.stage); else row = value
    }
  })
  const exit = new Promise<void>(resolve => child.once('close', () => resolve()))
  return {
    row: () => row, stages: () => [...stages],
    /** One thing at a time. The phone says `did <order>` once it has. */
    order(what: string) { adb('shell', `run-as ${PACKAGE} sh -c 'echo ${what} > files/order.new && mv files/order.new files/forwarded-phone-order'`) },
    /** Whether the phone's own checks passed, and what it said if not. */
    async result() { await exit; return /^OK \(1 test\)\s*$/m.test(text) ? 'passed' : text.slice(-6000) },
    /** What the app itself logged about its call. It logs no address, key or link. */
    log() { return adb('logcat', '-d', '-v', 'time', '-s', 'KithMootMedia', 'KithMootJoin', 'AndroidRuntime:E').split('\n').slice(-80).join('\n') },
    running: () => child.exitCode === null,
    stop() { if (child.exitCode === null) { child.kill(); try { adb('shell', 'am', 'force-stop', PACKAGE) } catch { /* Gone already. */ } } },
  }
}
