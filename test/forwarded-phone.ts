import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACKAGE = 'dev.forgesworn.kithmoot.callprobe'

/** What the phone says about itself twice a second. `received` counts up, by
 * the first letters of a device's key and what it sends: milliseconds of sound
 * that could be heard, or pictures drawn. */
export interface PhoneRow { at: number; out: boolean; notice: string; connected: number; others: number; routes: string[]; received: Record<string, number>
  /** What the phone keeps of the call for the others, while it does. */
  keeper?: { phase: string; people: number; trouble: string; outside: string[] } }

/** Point the whole disposable emulator at the disposable node and at nothing
 * else, so that the app itself can be used unchanged: its names, its TLS port
 * and the certificate that it trusts. Only an image without Google apps lets
 * a computer do this. Everything goes when the emulator is deleted. */
function isolate(adb: (...args: string[]) => string, port: number, certificate: string): void {
  adb('root'); adb('wait-for-device')
  if (adb('shell', 'id', '-u') !== '0') throw Error('Expected an emulator that lets this computer in')
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-phone-'))
  try {
    const pem = join(directory, 'node.pem'), script = join(directory, 'isolate.sh')
    writeFileSync(pem, certificate)
    const name = execFileSync('openssl', ['x509', '-in', pem, '-noout', '-subject_hash_old'], { encoding: 'utf8' }).trim()
    if (!/^[0-9a-f]{8}$/.test(name)) throw Error('Expected a certificate')
    writeFileSync(script, `set -e
cd /data/local/tmp
printf '127.0.0.1 localhost\n::1 ip6-localhost\n10.0.2.2 node.example turn.node.example\n' > hosts
chcon u:object_r:system_file:s0 hosts; chmod 644 hosts
mount --bind hosts /system/etc/hosts
trusted=/system/etc/security/cacerts
mkdir -m 700 cacerts; cp /apex/com.android.conscrypt/cacerts/* cacerts/
mount -t tmpfs tmpfs $trusted
mv cacerts/* $trusted/; mv node.pem $trusted/${name}.0
chmod 644 $trusted/*; chcon u:object_r:system_file:s0 $trusted/*
for zygote in $(pidof zygote64 zygote); do nsenter --mount=/proc/$zygote/ns/mnt -- mount --bind $trusted /apex/com.android.conscrypt/cacerts; done
iptables -t nat -A OUTPUT -d 10.0.2.2 -p tcp --dport 443 -j DNAT --to-destination 10.0.2.2:${port}
iptables -I OUTPUT ! -d 10.0.2.2 ! -o lo -j REJECT
ip6tables -I OUTPUT ! -o lo -j REJECT
echo isolated
`)
    adb('push', pem, script, '/data/local/tmp/')
    if (adb('shell', 'sh', '/data/local/tmp/isolate.sh').split('\n').at(-1) !== 'isolated') throw Error('The emulator was not isolated')
  } finally { rmSync(directory, { recursive: true, force: true }) }
  adb('shell', 'wm', 'dismiss-keyguard'); adb('shell', 'svc', 'power', 'stayon', 'true')
}

/** A phone in a disposable emulator on this computer, taking part with the
 * app's own call code, or as the whole app used through its own buttons. The Android repository's `check-rtp-emulator.py` boots
 * it, installs the probe build and gives its serial in ANDROID_SERIAL. */
export function androidPhone(link: string, node: { port: number; certificate: string
  /** The disposable room's key, if this phone also has to keep the call. */
  authority?: string }, whole: 'call' | 'app' = 'call') {
  const serial = process.env.ANDROID_SERIAL ?? ''
  if (!/^emulator-[0-9]+$/.test(serial)) throw Error('Select the dedicated disposable emulator')
  const adb = (...args: string[]) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
  if (adb('shell', 'getprop', 'ro.kernel.qemu') !== '1' || !adb('shell', 'pm', 'path', PACKAGE + '.test').startsWith('package:')) throw Error('Expected the disposable probe build')
  const directory = mkdtempSync(join(tmpdir(), 'kithmoot-phone-')), config = join(directory, 'phone.json'), shared = '/data/local/tmp/kithmoot-forwarded-phone.json'
  const files = `/data/user/0/${PACKAGE}/files`
  if (whole === 'app') isolate(adb, node.port, node.certificate)
  try {
    writeFileSync(config, JSON.stringify({ browserLink: link, ...node }), { mode: 0o600 })
    adb('push', config, shared)
    adb('shell', 'run-as', PACKAGE, 'mkdir', '-p', 'files')
    adb('shell', 'run-as', PACKAGE, 'cp', shared, 'files/forwarded-phone.json')
  } finally { rmSync(directory, { recursive: true, force: true }); try { adb('shell', 'rm', '-f', shared) } catch { /* The emulator is disposable. */ } }
  const child = spawn('adb', ['-s', serial, 'shell', 'am', 'instrument', '-w', '-r', '-e', 'class', `dev.forgesworn.kithmoot.node.${whole === 'app' ? 'ForwardedRoomAppTest' : 'ForwardedNodeCallTest'}`,
    '-e', 'nodeConfig', files + '/forwarded-phone.json', PACKAGE + '.test/androidx.test.runner.AndroidJUnitRunner'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let text = '', rest = '', row: PhoneRow | undefined, cost: Record<string, number> | undefined, labels: string[] = []
  const stages: string[] = []
  child.stdout.on('data', chunk => {
    const lines = (rest + String(chunk)).split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      const found = /^INSTRUMENTATION_STATUS: phone=(\{.*\})\s*$/.exec(line)
      if (!found) { if (!line.startsWith('INSTRUMENTATION_STATUS') && text.length < 200_000) text += line + '\n'; continue }
      const value = JSON.parse(found[1]!)
      if (value.stage) stages.push(value.stage); else if (value.cost) cost = value.cost; else if (value.labels) labels = value.labels; else row = value
    }
  })
  const exit = new Promise<void>(resolve => child.once('close', () => resolve()))
  return {
    row: () => row, stages: () => [...stages],
    /** What a round for 32 people costs its processor, in ms. */
    cost: () => cost,
    /** The words on the app's screen when it was last asked to look. */
    labels: () => labels,
    picture(path: string) { writeFileSync(path, execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], { maxBuffer: 32 << 20, timeout: 30_000 })) },
    /** Stop the whole app where it is, as a phone does to save power, or let it go on. */
    freeze(frozen: boolean) { adb('shell', `run-as ${PACKAGE} sh -c 'kill -${frozen ? 'STOP' : 'CONT'} $(pidof ${PACKAGE})'`) },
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
