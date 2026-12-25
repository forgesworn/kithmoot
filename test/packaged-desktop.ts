import { chromium, type BrowserContext, type Page } from '@playwright/test'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface PackagedDesktop {
  context: BrowserContext; page: Page; stop(): Promise<void>
  /** As when the lid is closed: nothing of it runs. */
  sleep(on: boolean): void
  /** What its network lets through. The trial keeps its own hold on the app. */
  network(state: 'whole' | 'none' | 'no udp'): void
  /** At most this much of what the relay sends gets through, such as `900kbit`. */
  narrow(rate?: string): void
}

/** The packaged Linux app in a container of its own: see
 * desktop/test/linux-call/README.md. */
export async function packagedDesktop(directory: string, ports: { tcp: number[]; udp: number[] }, args: string[]):
    Promise<PackagedDesktop> {
  const name = `kithmoot-call-${process.pid}-${Date.now()}`, scratch = mkdtempSync(join(tmpdir(), 'kithmoot-packaged-'))
  writeFileSync(join(scratch, 'args'), [...args, '--user-data-dir=/profile/data', '--remote-debugging-port=9333'].join('\n') + '\n')
  let log = ''
  const child = spawn('docker', ['run', '--rm', '--name', name, '--shm-size=1g', '--cap-add=NET_ADMIN', '--cap-add=SYS_ADMIN', '--security-opt', 'seccomp=unconfined',
    '--sysctl', 'net.ipv4.conf.all.route_localnet=1', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--dns', '127.0.0.1', '--add-host=host.docker.internal:host-gateway',
    '-p', '127.0.0.1::9444', '-e', `LOSS_IN=${process.env.E2E_FORWARDED_LOSS_IN ?? ''}`, '-e', `NETEM=${(process.env.E2E_FORWARDED_NETEM ?? '').replaceAll(',', ' ')}`,
    '-v', `${directory}:/package:ro`, '-v', `${join(scratch, 'args')}:/args:ro`,
    'kithmoot-call', '/start.sh', ports.tcp.join(), ports.udp.join()])
  for (const from of [child.stdout, child.stderr]) from.on('data', data => { log = (log + String(data)).slice(-20_000) })
  const docker = (...words: string[]) => {
    const { status, stderr } = spawnSync('docker', words, { encoding: 'utf8' })
    if (status) throw Error(`docker ${words[0]}: ${stderr}`)
  }
  const network: PackagedDesktop['network'] = state => {
    const kind = { whole: undefined, none: '', 'no udp': '-p udp' }[state]
    // Where a packet has its real address: after it is redirected on its way
    // out, and before that is undone on its way in.
    docker('exec', name, 'bash', '-ec', `host=$(getent ahostsv4 host.docker.internal | head -1 | cut -d' ' -f1)
      iptables -t mangle -F POSTROUTING; iptables -t raw -F PREROUTING
      ${kind === undefined ? '' : `iptables -t mangle -A POSTROUTING -d $host ${kind} -j DROP; iptables -t raw -A PREROUTING -s $host ${kind} -j DROP`}`)
  }
  const narrow: PackagedDesktop['narrow'] = rate => {
    docker('exec', name, 'bash', '-ec', `tc qdisc del dev eth0 ingress 2>/dev/null || true
      ${rate ? `tc qdisc add dev eth0 handle ffff: ingress; tc filter add dev eth0 parent ffff: protocol ip u32 match ip protocol 17 0xff police rate ${rate} burst 48k drop flowid :1` : ''}`)
  }
  const stop = async () => {
    spawnSync('docker', ['kill', name])
    rmSync(scratch, { recursive: true, force: true })
  }
  try {
    for (const until = Date.now() + 60_000; ; await new Promise(done => setTimeout(done, 500))) {
      if (child.exitCode !== null || Date.now() > until) throw Error(`The packaged app did not start\n${log}`)
      const port = spawnSync('docker', ['port', name, '9444'], { encoding: 'utf8' }).stdout.trim().split(':').at(-1)
      if (!port) continue
      const there = await fetch(`http://127.0.0.1:${port}/json/list`).then(answer => answer.json() as Promise<{ type: string }[]>, () => undefined)
      if (!there?.some(target => target.type === 'page')) continue
      const context = (await chromium.connectOverCDP(`http://127.0.0.1:${port}`)).contexts()[0]!
      return { context, page: context.pages()[0]!, stop, network, narrow, sleep: on => docker(on ? 'pause' : 'unpause', name) }
    }
  } catch (error) { await stop(); throw error }
}
