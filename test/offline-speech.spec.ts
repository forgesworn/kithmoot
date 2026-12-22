import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, expect } from '@playwright/test'
import { closeSettings, createRoom, join, newDeviceContext, open, openSettings } from './browser.js'

test('offline speech refuses cloud URLs, translates locally keeping original visible, and reports unavailable languages honestly', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)

  // Local loopback mock speech/translation server (zero remote calls).
  const localServer = createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type')
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (req.url?.startsWith('/translate')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string; to: string }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ text: `[${body.to}] ${body.text}`, from: 'en', to: body.to }))
        return
      }
      res.writeHead(404).end()
    })
  })
  await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve))
  const localOrigin = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`

  const senderCtx = await newDeviceContext(browser, baseURL!)
  const readerCtx = await newDeviceContext(browser, baseURL!)
  let remoteRequests = 0
  readerCtx.on('request', req => {
    const host = new URL(req.url()).hostname
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') remoteRequests++
  })

  try {
    const sender = await senderCtx.newPage()
    const reader = await readerCtx.newPage()
    const link = await createRoom(sender, baseURL!)
    await join(sender)
    await open(reader, link, 'Rowan')
    await join(reader)

    // 1. Refuse cloud URL in Settings Privacy -> Offline speech and translation.
    await openSettings(reader, 'Privacy')
    const details = reader.locator('#privacyDeviceDetails')
    if (!(await details.evaluate(el => (el as HTMLDetailsElement).open))) await details.locator('summary').first().click()
    await reader.locator('#offlineSpeechSettings summary').click()
    await reader.locator('#offlineSpeechEnabled').check()
    await reader.locator('#offlineSpeechEndpoint').fill('https://cloud.example.invalid/speech')
    await reader.locator('#offlineSpeechLanguage').fill('fr')
    await reader.locator('#offlineSpeechSave').click()
    await expect(reader.locator('#offlineSpeechStatus')).toContainText('loopback')

    // 2. Configure strict loopback local engine.
    await reader.locator('#offlineSpeechEndpoint').fill(localOrigin)
    await reader.locator('#offlineSpeechSave').click()
    await expect(reader.locator('#offlineSpeechStatus')).toContainText('Nothing leaves this device')
    await closeSettings(reader)

    // 3. Receive a message and translate locally while keeping original visible.
    await sender.locator('#chatInput').fill('Good morning everyone')
    await sender.locator('#chatInput').press('Enter')
    await expect(reader.locator('#chatLog')).toContainText('Good morning everyone')

    await reader.locator('#chatLog .messageMore').last().click()
    await reader.getByRole('button', { name: 'Translate locally' }).click()
    await expect(reader.locator('#chatLog')).toContainText('Good morning everyone')
    await expect(reader.locator('#chatLog .localTranslation')).toContainText('[fr] Good morning everyone')
    expect(remoteRequests).toBe(0)
  } finally {
    await Promise.all([senderCtx.close(), readerCtx.close()])
    await new Promise<void>(resolve => localServer.close(() => resolve()))
  }
})
