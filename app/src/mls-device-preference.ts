/** Device preference only. Never use this as authorisation for an invitation or room. */
export const mlsPreferenceKey = 'kithmoot.mls.enabled.v1'

export function mlsOptedIn(): boolean {
  try { return localStorage.getItem(mlsPreferenceKey) === '1' }
  catch { return false }
}

export function saveMlsOptIn(enabled: boolean): boolean {
  try {
    if (enabled) localStorage.setItem(mlsPreferenceKey, '1')
    else localStorage.removeItem(mlsPreferenceKey)
    return localStorage.getItem(mlsPreferenceKey) === (enabled ? '1' : null)
  } catch { return false }
}
