import type { ScreenDriver } from './contract.js'
import type { PrivateGroupsDeps } from './ctx.js'

export function driverAvailable(product?: PrivateGroupsDeps['product']): boolean {
  return !!product || (import.meta.env.DEV === true && import.meta.env.VITE_PRIVATE_GROUPS_UI === 'fake')
}

/** A missing product driver can never fall through to the gallery. */
export async function createDriver(product?: PrivateGroupsDeps['product']): Promise<ScreenDriver | undefined> {
  if (product) return product.enabled() ? product.load() : undefined
  if (import.meta.env.DEV === true && import.meta.env.VITE_PRIVATE_GROUPS_UI === 'fake') {
    const { createFakeDriver } = await import('./fake-driver.js')
    return createFakeDriver()
  }
  return undefined
}
