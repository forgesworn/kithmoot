import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cpus = { x64: { platform: 'amd64', machine: 62 }, arm64: { platform: 'arm64', machine: 183 } }
const build = `
  cat > /tmp/wayland-window.c
  apt-get -qq update >&2
  apt-get -qq install -y --no-install-recommends gcc libc6-dev pkg-config libportal-dev libpipewire-0.3-dev >&2
  cc -std=gnu17 -O2 -Wall -Wextra -Werror -o /tmp/wayland-window /tmp/wayland-window.c \\
    $(pkg-config --cflags --libs gio-2.0 libportal libpipewire-0.3)
  cat /tmp/wayland-window
`

export async function stageWaylandWindowHelper(arch) {
  const cpu = cpus[arch]
  if (!cpu) throw new Error('Unsupported Wayland window capture target')
  const source = await readFile(resolve(root, 'native/wayland-window.c'))
  const result = spawnSync('docker', ['run', '--rm', '-i', '--platform', `linux/${cpu.platform}`,
    '-e', 'DEBIAN_FRONTEND=noninteractive', 'debian:bookworm-slim', 'sh', '-ec', build], {
    input: source, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const binary = result.stdout
  if (result.status !== 0 || !binary || binary.length < 64 || binary.readUInt32BE(0) !== 0x7f454c46 ||
      binary[4] !== 2 || binary[5] !== 1 || binary.readUInt16LE(18) !== cpu.machine)
    throw new Error(`Wayland window capture helper build failed for ${arch}: ${result.error?.message ?? result.status}`)
  const dir = resolve(root, `artifacts/wayland-window-helper/${arch}/wayland-window-helper`)
  const executable = resolve(dir, 'wayland-window')
  await mkdir(dir, { recursive: true })
  await writeFile(executable, binary)
  await chmod(executable, 0o755)
  return { dir, executable }
}
