/**
 * Public Blossom servers run by other people, offered as a convenience. This
 * is a short list on purpose, and listing a server is not consent to use it.
 * The first is the default.
 *
 * Plain data with no imports: `scripts/check-public-file-servers.mjs` reads
 * this file as it is, every day, to see that each server still takes what
 * KithMoot sends.
 */

export interface PublicFileServer {
  readonly origin: string
  /** What the choice is called in Settings. */
  readonly name: string
  readonly operator: string
  /** Where a person can read about or reach the operator. */
  readonly about: string
  /** The largest file, before encryption, that fits. */
  readonly maxBytes: number
  /** The day the round trip below last passed. */
  readonly checked: string
}

/**
 * An entry qualifies when we can name its operator and find published rules
 * or a contact, and a real round trip passed on the `checked` date: upload of
 * an `application/vnd.forgesworn.encrypted` envelope, fetch by hash with CORS
 * from another origin, and a BUD-02 delete.
 *
 * Tried on 2026-12-24 and left out: Yakihonne, Primal, nostr.build,
 * blossom.band, nostrcheck.me, 24242.io and nostr.media refuse the type;
 * nostr.download, blossom.jumble.social and files.sovbit.host worked but
 * publish no rules we could find; blossom.dreamith.to is Ditto's operator
 * again.
 *
 * Ditto and data.haus take more than KithMoot sends, so their size is
 * KithMoot's own limit. Nostria's 20 MiB is for the encrypted file, which
 * holds the name and type (up to 4,100 bytes) as well and is padded to the
 * next whole MiB, so the most that fits is 19 MiB less those bytes.
 *
 * No ForgeSworn host may ever appear here (the test suite checks).
 */
export const PUBLIC_FILE_SERVERS: readonly PublicFileServer[] = Object.freeze([
  Object.freeze({ origin: 'https://blossom.ditto.pub', name: 'Ditto', operator: 'Soapbox', about: 'https://ditto.pub/safety', maxBytes: 268435456, checked: '2026-12-24' }),
  Object.freeze({ origin: 'https://blossom.data.haus', name: 'data.haus', operator: 'psic4t', about: 'https://data.haus/tos.html', maxBytes: 268435456, checked: '2026-12-24' }),
  Object.freeze({ origin: 'https://mibo.nostria.app', name: 'Nostria', operator: 'Nostria', about: 'https://www.nostria.app/terms', maxBytes: 19922944 - 4100, checked: '2026-12-24' }),
])

/** Servers KithMoot once listed that now refuse its encrypted files. A choice
 * naming one can only fail, so it is not a destination and is asked again.
 * Files already there still open, and can still be deleted. */
export const RETIRED_PUBLIC_FILE_SERVERS: readonly string[] = Object.freeze(['https://blossom.yakihonne.com'])
