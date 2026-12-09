#!/usr/bin/env node
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRealtimeOperator } from './realtime-operator.js'

const runtime = resolve(dirname(fileURLToPath(import.meta.url)), 'realtime-runtime')
void startRealtimeOperator(process.argv[2], runtime).catch(() => {
  process.stderr.write('Realtime operator stopped; check private configuration\n')
  process.exitCode = 1
})
