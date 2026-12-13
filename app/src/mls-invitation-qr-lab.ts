// The local mixed lab replaces the optical path with images. Never export the
// invitation text or an unframed response to the external controller here.
import { decode } from '@forgesworn/qr'
import { base64Encode, base64Decode } from './mls-vault.js'
import { invitationQrFrames, InvitationQrScan } from './mls-invitation-qr.js'
import { renderQr } from './qr.js'

export async function renderInvitationScreens(authorization: Uint8Array): Promise<string[]> {
  const canvas = document.createElement('canvas')
  const screens: string[] = []
  try {
    for (const text of invitationQrFrames(base64Encode(authorization))) {
      await renderQr(canvas, text, 512)
      screens.push(canvas.toDataURL('image/png').split(',')[1])
    }
    return screens
  } finally { canvas.width = canvas.height = 0; authorization.fill(0) }
}

export async function readResponseScreens(authorization: Uint8Array, images: unknown): Promise<Uint8Array | undefined> {
  if (!Array.isArray(images) || images.length < 1 || images.length > 172) throw new Error('Bounded QR images required.')
  const scan = new InvitationQrScan(base64Encode(authorization))
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 512
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  let result: string | undefined
  try {
    for (const text of images) {
      const bytes = typeof text === 'string' && text.length <= 65536 && base64Decode(text)
      if (result || !bytes || bytes.length < 32) throw new Error('Unexpected QR image.')
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
          header.getUint32(12) !== 0x49484452 || header.getUint32(16) !== 512 || header.getUint32(20) !== 512) throw new Error('QR image bounds.')
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
      try {
        if (bitmap.width !== 512 || bitmap.height !== 512) throw new Error('QR image size.')
        context.drawImage(bitmap, 0, 0)
        const decoded = decode(context.getImageData(0, 0, 512, 512))
        if (!decoded) throw new Error('Unreadable QR image.')
        result = scan.read(decoded.text)
      } finally { bitmap.close() }
    }
    return result && result.length ? base64Decode(result) : undefined
  } finally {
    scan.close()
    canvas.width = canvas.height = 0
  }
}
