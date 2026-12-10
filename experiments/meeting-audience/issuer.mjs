import { constants, createPublicKey, KeyObject, privateEncrypt, publicDecrypt, timingSafeEqual } from 'node:crypto'

// RFC 9474 BlindSign uses a raw RSA private operation followed by a public
// check for faults. Use OpenSSL for the primitive. The browser's RFC 9474
// library prepares the PSS encoding and removes the blind.
export function createBlindSigner(key) {
  const privateKey = KeyObject.from(key)
  const publicKey = createPublicKey(privateKey)
  return bytes => {
    const signature = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, bytes)
    const checked = publicDecrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, signature)
    if (!timingSafeEqual(bytes, checked)) throw new Error('Blind signature failed the public check')
    return signature
  }
}
