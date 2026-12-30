import { describe, it, expect } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, verifiedSymbol, type Event } from 'nostr-tools/pure'
import { nip44 } from 'nostr-tools'
import { deriveRoom } from './room.js'
import { createDeviceCredential } from './credential.js'
import { encodeRosterEvent, decodeRosterEvent, newSid, presenceKey, MAX_FUTURE_SKEW_SECONDS } from './roster.js'
import type { RosterEntry } from './types.js'
import { localIdentity } from './identity.js'
import { sanitiseDisplayName, MAX_DISPLAY_NAME_LENGTH } from './display-name.js'
import { spryDevicePublicKey } from './spry-key.js'

const NOW = 1_800_000_000

async function fixture() {
  const secret = new Uint8Array(32).fill(9)
  const { roomId, roomKey } = deriveRoom(secret)
  const participantSk = generateSecretKey()
  const deviceSk = generateSecretKey()
  const device = getPublicKey(deviceSk)
  const credential = await createDeviceCredential({
    identity: localIdentity(participantSk),
    devicePubkey: device,
    roomId,
    expiresAt: NOW + 3600,
  })
  const entry: RosterEntry = {
    participant: getPublicKey(participantSk),
    device,
    credential,
    tracks: [{ trackId: 't1', role: 'screen' }],
    claims: { mic: NOW },
    updatedAt: NOW,
  }
  return { roomId, roomKey, deviceSk, entry }
}

describe('roster events', () => {
  it('requires exact recording capabilities and keeps absent clients byte-compatible', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const opts = { roomId, roomKey, deviceSk }
    for (const profile of [2, 3, 4] as const) {
      const withCapability = encodeRosterEvent({ ...entry, recordingProfile: profile }, opts)
      expect(decodeRosterEvent(withCapability, { roomId, roomKey, now: NOW })?.recordingProfile).toBe(profile)
    }
    for (const bad of [undefined, null, true, '2', '4', 1, 5, 4.1, {}, []]) {
      const offered = { ...entry, recordingProfile: bad } as unknown as RosterEntry
      const event = encodeRosterEvent(offered, opts)
      const plaintext = JSON.parse(nip44.v2.decrypt(event.content, roomKey))
      expect(plaintext).toEqual(JSON.parse(JSON.stringify(entry)))
      // Exercise the decoder independently of our encoder's sanitisation.
      const hostile = finalizeEvent({ kind: event.kind, tags: event.tags, created_at: event.created_at,
        content: nip44.v2.encrypt(JSON.stringify(offered), roomKey) }, deviceSk)
      const decoded = decodeRosterEvent(hostile, { roomId, roomKey, now: NOW })
      expect(decoded).not.toBeNull()
      expect(decoded?.recordingProfile).toBeUndefined()
    }
  })
  it('carries a call membership, and drops a malformed one without losing the entry', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const onCall: RosterEntry = { ...entry, call: { id: 'A'.repeat(32), since: NOW - 30 } }
    const decoded = decodeRosterEvent(encodeRosterEvent(onCall, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(decoded?.call).toEqual({ id: 'a'.repeat(32), since: NOW - 30 })

    for (const bad of [{ id: 'short', since: NOW }, { id: 'a'.repeat(32), since: 'now' }, { id: 'a'.repeat(32) }, 'a'.repeat(32), true]) {
      const broken = { ...entry, call: bad } as unknown as RosterEntry
      const back = decodeRosterEvent(encodeRosterEvent(broken, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
      expect(back, JSON.stringify(bad)).not.toBeNull()
      expect(back!.call, JSON.stringify(bad)).toBeUndefined()
    }
  })

  it('carries away and an explicit decline independently of the current call', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const current = { id: '2'.repeat(32), since: NOW - 20 }
    const declined = '3'.repeat(32)
    const read = (fields: Partial<RosterEntry>) => decodeRosterEvent(
      encodeRosterEvent({ ...entry, ...fields }, { roomId, roomKey, deviceSk }),
      { roomId, roomKey, now: NOW },
    )
    expect(read({ call: current, callAway: true, callDeclined: declined }))
      .toMatchObject({ call: current, callAway: true, callDeclined: declined })
    expect(read({ callAway: true })?.callAway).toBeUndefined()
    const farewell = read({ call: current, callAway: true, callDeclined: declined, left: true })
    expect(farewell?.callAway).toBeUndefined()
    expect(farewell?.callDeclined).toBeUndefined()
    expect(read({ callDeclined: 'bad' })?.callDeclined).toBeUndefined()
  })

  it('round-trips an entry through encryption', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    // Compared against the wire shape rather than the fixture object: the
    // ciphertext is JSON, so symbol-keyed properties never survive the trip,
    // and `finalizeEvent` stamps verifiedSymbol on the credential it mints.
    // Everything that actually crosses the wire must come back identical.
    expect(decoded).toEqual(JSON.parse(JSON.stringify(entry)))
  })

  it('hands back a credential that is not pre-marked verified', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    // A decoded credential carrying a cached verdict would make any later
    // verifyEvent on it a no-op for whoever we hand it to.
    expect(decoded!.credential[verifiedSymbol]).toBeUndefined()
  })

  it('leaves no participant pubkey readable on the wire', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const wire = JSON.stringify(event)
    expect(wire).not.toContain(entry.participant)
  })

  it('tags the event with the room id so it is subscribable', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(event.tags).toContainEqual(['d', roomId])
  })

  it('returns null when the room key is wrong', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const wrongKey = new Uint8Array(32).fill(1)
    expect(decodeRosterEvent(event, { roomId, roomKey: wrongKey, now: NOW })).toBeNull()
  })

  it('returns null when the credential does not authorise the signing device', async () => {
    const { roomId, roomKey, entry } = await fixture()
    const impostorSk = generateSecretKey()
    // The impostor signs the event, but the credential names a different device.
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk: impostorSk })
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('returns null when the credential has expired', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW + 999_999 })).toBeNull()
  })

  it('re-verifies the signature even when the event arrives pre-marked verified', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const genuine = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })

    // Everything the decoder checks after decryption still lines up - the
    // device signed it, the credential authorises that device - so the only
    // thing standing between this event and the roster is the signature over
    // the swapped ciphertext. nostr-tools caches verification results on the
    // event object, so an attacker who sets that cache skips the check
    // entirely unless the decoder verifies a stripped copy.
    const forged: Event = {
      ...genuine,
      content: nip44.v2.encrypt(
        JSON.stringify({ ...entry, tracks: [{ trackId: 'forged', role: 'screen' }] }),
        roomKey,
      ),
    }
    forged[verifiedSymbol] = true

    expect(decodeRosterEvent(forged, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('returns null for malformed ciphertext rather than throwing', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = { ...encodeRosterEvent(entry, { roomId, roomKey, deviceSk }), content: 'rubbish' }
    expect(() => decodeRosterEvent(event, { roomId, roomKey, now: NOW })).not.toThrow()
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('normalises device and participant to lower case, even when the entry itself names them in upper case', async () => {
    // Nothing on the wire stops a publisher writing its own device/participant
    // fields in upper-case hex - the signature only binds the event, not the
    // case of a string inside its encrypted JSON content. This is the
    // boundary: everything downstream (`Peer`'s tiebreak, `resolveSingularRoles`,
    // every Map/Set keyed on a device string) must see one canonical spelling.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const shouted: RosterEntry = { ...entry, device: entry.device.toUpperCase(), participant: entry.participant.toUpperCase() }
    const event = encodeRosterEvent(shouted, { roomId, roomKey, deviceSk })

    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })

    expect(decoded?.device).toBe(entry.device.toLowerCase())
    expect(decoded?.participant).toBe(entry.participant.toLowerCase())
  })

  it('BUG (M4): refuses an entry stamped further into the future than clock skew allows', async () => {
    // `updatedAt` decides which of two entries for one device wins, so an
    // entry stamped in the year 3000 can never be superseded by a genuine
    // later one - the device pins itself into the roster for good.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent({ ...entry, updatedAt: 9e15 }, { roomId, roomKey, deviceSk })

    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).toBeNull()
  })

  it('accepts an entry from a device whose clock is a little fast', async () => {
    // Real clocks disagree. The rule has to refuse a pin without refusing a
    // device that is thirty seconds ahead.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const ahead = NOW + MAX_FUTURE_SKEW_SECONDS - 1
    const event = encodeRosterEvent({ ...entry, updatedAt: ahead }, { roomId, roomKey, deviceSk })

    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })?.updatedAt).toBe(ahead)
  })

  it('BUG (M4): drops a singular-role claim stamped further into the future than clock skew allows', async () => {
    // Most recent claim wins, so a claim stamped in the year 3000 locks the
    // microphone against that participant's own other devices for ever.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(
      { ...entry, claims: { mic: 9e15, monitor: NOW } },
      { roomId, roomKey, deviceSk },
    )

    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    // The device stays in the room - a bad claim costs the claim, not the
    // device's presence - but the claim itself is gone.
    expect(decoded).not.toBeNull()
    expect(decoded?.claims.mic).toBeUndefined()
    expect(decoded?.claims.monitor).toBe(NOW)
  })
})

describe('roster display names', () => {
  it('carries a name through the encrypted round trip', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const named = { ...entry, name: 'Robin' }
    const event = encodeRosterEvent(named, { roomId, roomKey, deviceSk })
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })!.name).toBe('Robin')
  })

  it('keeps the name inside the ciphertext, where the participant pubkey already is', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent({ ...entry, name: 'Robin' }, { roomId, roomKey, deviceSk })
    // A relay learning who is in a room by name would be worse than a relay
    // learning their pubkey, not better.
    expect(JSON.stringify(event)).not.toContain('Robin')
  })

  it('has no name at all when none was set, so the wire is unchanged for anyone who never types one', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const withUndefined = encodeRosterEvent({ ...entry, name: undefined }, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(withUndefined, { roomId, roomKey, now: NOW })
    expect(decoded).not.toHaveProperty('name')
  })

  it('carries a farewell as `left: true`, and nothing else on the wire changes', async () => {
    // Departure is a first-class fact, not a guess made from an empty track
    // list: a device with everything switched off looks the same as one on
    // its way out, and only one of them should vanish from the room.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const farewell: RosterEntry = { ...entry, tracks: [], claims: {}, reply: true, left: true }
    const event = encodeRosterEvent(farewell, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.left).toBe(true)
    // An entry that is not a farewell has no `left` at all - byte-identical
    // to what every client published before departures existed.
    const staying = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(JSON.parse(nip44.v2.decrypt(staying.content, roomKey))).not.toHaveProperty('left')
  })

  it('accepts only an honest `true` for `left`; anything else is not a departure', async () => {
    // A truthy string or a 1 from a looser implementation must not read as
    // a farewell, because a farewell removes somebody from the room.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    for (const hostile of ['yes', 1, {}, [], 'true']) {
      const event = encodeRosterEvent({ ...entry, left: hostile } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `left=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded, `left=${JSON.stringify(hostile)}`).not.toHaveProperty('left')
    }
  })

  it('neutralises a hostile name on the way in, whatever the sender did on the way out', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    // Published by a client that never sanitised anything: an RTL override,
    // a smuggled newline, a zero-width space, and far too many characters.
    const hostile = `‮nerrad\nadmin​${'x'.repeat(200)}`
    const event = encodeRosterEvent(
      { ...entry, name: hostile } as RosterEntry,
      { roomId, roomKey, deviceSk },
    )
    // Sanitised twice over: encode will not put it on the wire, and decode
    // will not accept it if some other implementation did.
    const raw = JSON.parse(nip44.v2.decrypt(event.content, roomKey)) as RosterEntry
    expect(raw.name).toBe(sanitiseDisplayName(hostile))

    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })!
    // The override is gone, the newline became a space, the zero-width
    // space closed up, and what is left is capped.
    expect(decoded.name).toBe(`nerrad admin${'x'.repeat(MAX_DISPLAY_NAME_LENGTH - 'nerrad admin'.length)}`)
    expect(decoded.name).not.toMatch(/\p{C}/u)
    expect([...decoded.name!].length).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH)
  })

  it('drops a name that is not a string, rather than rendering whatever it is', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(
      { ...entry, name: { toString: () => 'Robin' } } as unknown as RosterEntry,
      { roomId, roomKey, deviceSk },
    )
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).not.toHaveProperty('name')
  })

  it('never lets a name stand in for the pubkey it is decoded alongside', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent({ ...entry, name: 'Robin' }, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })!
    // The credential still decides who this is. A name is a label on it.
    expect(decoded.participant).toBe(entry.participant)
    expect(decoded.device).toBe(entry.device)
  })
})

describe('the page-session id', () => {
  it('round-trips, and is lower-cased on the way in like every other hex field', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const decoded = decodeRosterEvent(
      encodeRosterEvent({ ...entry, sid: '0A1B2C3D' }, { roomId, roomKey, deviceSk }),
      { roomId, roomKey, now: NOW },
    )
    expect(decoded?.sid).toBe('0a1b2c3d')
    expect(presenceKey(decoded!)).toBe(`${entry.device}|0a1b2c3d`)
  })

  it('is absent when nobody set one, so the wire is unchanged for a client that has never heard of it', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(JSON.parse(nip44.v2.decrypt(event.content, roomKey))).not.toHaveProperty('sid')
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).not.toHaveProperty('sid')
    // And such an entry is held under the device key alone: exactly one
    // entry per device, last writer wins, as it always was.
    expect(presenceKey(decoded!)).toBe(entry.device)
  })

  it('drops a malformed one and keeps the entry: it is a map key at every reader', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    for (const hostile of ['', 'zzzzzzzz', 'a'.repeat(9), 'abc', 42, {}, ['0a1b2c3d'], 'a'.repeat(4096)]) {
      const event = encodeRosterEvent({ ...entry, sid: hostile } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `sid=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded, `sid=${JSON.stringify(hostile)}`).not.toHaveProperty('sid')
    }
  })

  it('mints eight lower-case hex characters, differently every time', () => {
    const minted = new Set(Array.from({ length: 64 }, () => newSid()))
    for (const sid of minted) expect(sid).toMatch(/^[0-9a-f]{8}$/)
    // A repeat inside sixty-four draws of 2^32 would be a broken generator,
    // not bad luck.
    expect(minted.size).toBe(64)
  })
})

describe('callProfile', () => {
  it('admits Fleetwing readiness only for the current profile 2 call join, separately from a requirement', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const joined: RosterEntry = { ...entry, callProfile: 2, call: { id: 'a'.repeat(32), since: NOW },
      callJoin: 'b'.repeat(32), fleetwingReady: 1 }
    const read = (patch: Record<string, unknown>) => decodeRosterEvent(
      encodeRosterEvent({ ...joined, ...patch }, { roomId, roomKey, deviceSk }),
      { roomId, roomKey, now: NOW },
    )
    expect(read({})?.fleetwingReady).toBe(1)
    expect(read({})?.fleetwing).toBeUndefined()
    for (const invalid of [{ left: true }, { callProfile: 1 }, { callJoin: 'x' }, { call: undefined },
      { fleetwingReady: '1' }, { fleetwingReady: true }]) expect(read(invalid)?.fleetwingReady).toBeUndefined()
  })

  it('round-trips the exact number 2', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const decoded = decodeRosterEvent(
      encodeRosterEvent({ ...entry, callProfile: 2 }, { roomId, roomKey, deviceSk }),
      { roomId, roomKey, now: NOW },
    )
    expect(decoded?.callProfile).toBe(2)
  })

  it('is absent when nobody set one, so the wire is unchanged for a client that has never heard of it', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(JSON.parse(nip44.v2.decrypt(event.content, roomKey))).not.toHaveProperty('callProfile')
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).not.toHaveProperty('callProfile')
  })

  it('only the exact number 2 counts; anything else drops the claim and keeps the entry', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    for (const hostile of ['2', 2.0001, 3, 1, 0, -2, true, null, {}, [2], '2.0']) {
      const event = encodeRosterEvent({ ...entry, callProfile: hostile } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `callProfile=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded, `callProfile=${JSON.stringify(hostile)}`).not.toHaveProperty('callProfile')
    }
  })
})

describe('spryKey', () => {
  it('round-trips a device\'s Spry key, lower-cased', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const spryKey = spryDevicePublicKey(deviceSk)
    const decoded = decodeRosterEvent(encodeRosterEvent({ ...entry, spryKey: spryKey.toUpperCase() }, { roomId, roomKey, deviceSk }), { roomId, roomKey, now: NOW })
    expect(decoded?.spryKey).toBe(spryKey)
  })

  it('is absent when unset, so the entry is byte-identical to one from before the field', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const plaintext = nip44.v2.decrypt(event.content, roomKey)
    expect(plaintext).not.toContain('spryKey')
    expect(plaintext).toBe(nip44.v2.decrypt(encodeRosterEvent({ ...entry, spryKey: undefined }, { roomId, roomKey, deviceSk }).content, roomKey))
    expect(decodeRosterEvent(event, { roomId, roomKey, now: NOW })).not.toHaveProperty('spryKey')
  })

  it('drops a hostile claim on the way in and out, never the entry', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    // 'f'.repeat(64) is above the field prime, so it is no x coordinate.
    for (const hostile of ['f'.repeat(64), 'ab', 'g'.repeat(64), ' '.repeat(64), 7, null, {}, [spryDevicePublicKey(deviceSk)], spryDevicePublicKey(deviceSk) + '00']) {
      const out = encodeRosterEvent({ ...entry, spryKey: hostile } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      expect(nip44.v2.decrypt(out.content, roomKey), `encode ${JSON.stringify(hostile)}`).not.toContain('spryKey')
      const event = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
      const raw = finalizeEvent({ kind: event.kind, created_at: event.created_at, tags: event.tags,
        content: nip44.v2.encrypt(JSON.stringify({ ...entry, spryKey: hostile }), roomKey) }, deviceSk)
      const decoded = decodeRosterEvent(raw, { roomId, roomKey, now: NOW })
      expect(decoded, `decode ${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded, `decode ${JSON.stringify(hostile)}`).not.toHaveProperty('spryKey')
    }
  })
})

describe('at most one track advert per role', () => {
  it('keeps the first advert for a role and drops a later duplicate, keeping the entry', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const tracks = [
      { trackId: 'cam-1', role: 'camera' as const },
      { trackId: 'cam-2', role: 'camera' as const },
      { trackId: 'screen-1', role: 'screen' as const },
    ]
    const event = encodeRosterEvent({ ...entry, tracks }, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).not.toBeNull()
    expect(decoded!.tracks).toEqual([{ trackId: 'cam-1', role: 'camera' }, { trackId: 'screen-1', role: 'screen' }])
  })

  it('drops adverts of the wrong shape without dropping the well-formed ones', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const tracks = [
      { trackId: 'mic-1', role: 'mic' as const },
      { role: 'camera' }, // no trackId
      { trackId: 42, role: 'screen' },
      { trackId: 'x', role: 'not-a-role' },
      null,
      'nonsense',
    ]
    const event = encodeRosterEvent({ ...entry, tracks } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).not.toBeNull()
    expect(decoded!.tracks).toEqual([{ trackId: 'mic-1', role: 'mic' }])
  })

  it('treats a non-array tracks field as no tracks at all, rather than losing the entry', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent({ ...entry, tracks: 'not-an-array' } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).not.toBeNull()
    expect(decoded!.tracks).toEqual([])
  })
})

describe('a track advert\'s muted flag', () => {
  it('round-trips the exact literal true', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const tracks = [{ trackId: 'mic-1', role: 'mic' as const, muted: true as const }]
    const event = encodeRosterEvent({ ...entry, tracks }, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded).not.toBeNull()
    expect(decoded!.tracks).toEqual([{ trackId: 'mic-1', role: 'mic', muted: true }])
  })

  it('only the exact literal true counts; anything else drops the flag and keeps the advert', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    for (const hostile of [false, 1, 'true', null, {}, [true], 0]) {
      const tracks = [{ trackId: 'mic-1', role: 'mic', muted: hostile }]
      const event = encodeRosterEvent({ ...entry, tracks } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `muted=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded!.tracks, `muted=${JSON.stringify(hostile)}`).toEqual([{ trackId: 'mic-1', role: 'mic' }])
    }
  })

  it('is absent when nobody set it, so an entry without it is byte-identical to one from before it existed', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const without = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    const plaintext = JSON.parse(nip44.v2.decrypt(without.content, roomKey))
    expect(plaintext.tracks).toEqual([{ trackId: 't1', role: 'screen' }])
    expect(plaintext.tracks[0]).not.toHaveProperty('muted')
    const decodedWithout = decodeRosterEvent(without, { roomId, roomKey, now: NOW })
    expect(decodedWithout!.tracks).toEqual([{ trackId: 't1', role: 'screen' }])
    expect(decodedWithout!.tracks[0]).not.toHaveProperty('muted')

    const withMute = encodeRosterEvent({ ...entry, tracks: [{ trackId: 't1', role: 'screen', muted: true }] }, { roomId, roomKey, deviceSk })
    const decodedWith = decodeRosterEvent(withMute, { roomId, roomKey, now: NOW })
    expect(decodedWith!.tracks).toEqual([{ trackId: 't1', role: 'screen', muted: true }])
  })
})

describe('the agent flag', () => {
  it('carries `agent: true`, and an entry without it is byte-identical to one from before agents existed', async () => {
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    const event = encodeRosterEvent({ ...entry, agent: true }, { roomId, roomKey, deviceSk })
    const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
    expect(decoded?.agent).toBe(true)
    const person = encodeRosterEvent(entry, { roomId, roomKey, deviceSk })
    expect(JSON.parse(nip44.v2.decrypt(person.content, roomKey))).not.toHaveProperty('agent')
  })

  it('accepts request receipt support only as true on an agent entry', async () => {
    const { entry, roomId, roomKey, deviceSk } = await fixture()
    for (const agent of [true, false, undefined]) {
      for (const requestReceipts of [true, false, 'true', 1, {}]) {
        const event = encodeRosterEvent({ ...entry, agent, requestReceipts } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
        const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
        expect(decoded).not.toBeNull()
        expect(decoded?.requestReceipts).toBe(agent === true && requestReceipts === true ? true : undefined)
        // Check the receive boundary independently of our encoder's sanitisation.
        const raw = finalizeEvent({ kind: event.kind, created_at: NOW, tags: event.tags,
          content: nip44.v2.encrypt(JSON.stringify({ ...entry, agent, requestReceipts }), roomKey) }, deviceSk)
        const fromExternal = decodeRosterEvent(raw, { roomId, roomKey, now: NOW })
        expect(fromExternal).not.toBeNull()
        expect(fromExternal?.requestReceipts).toBe(agent === true && requestReceipts === true ? true : undefined)
      }
    }
  })

  it('carries a maker\'s Lightning address on an agent entry, and costs only the claim when it is malformed', async () => {
    const { entry, roomId, roomKey, deviceSk } = await fixture()
    const good = encodeRosterEvent({ ...entry, agent: true, zap: 'Maker@Example.COM' }, { roomId, roomKey, deviceSk })
    expect(decodeRosterEvent(good, { roomId, roomKey, now: NOW })?.zap).toBe('maker@example.com')
    for (const bad of ['nope', 'a@b@example.com', 'maker@example.com:80', 'x'.repeat(300), 7, {}]) {
      const sent = encodeRosterEvent({ ...entry, agent: true, zap: bad } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      expect(JSON.parse(nip44.v2.decrypt(sent.content, roomKey))).not.toHaveProperty('zap')
      // The receive boundary, independent of our encoder's sanitisation.
      const raw = finalizeEvent({ kind: good.kind, created_at: NOW, tags: good.tags,
        content: nip44.v2.encrypt(JSON.stringify({ ...entry, agent: true, zap: bad }), roomKey) }, deviceSk)
      const decoded = decodeRosterEvent(raw, { roomId, roomKey, now: NOW })
      expect(decoded).not.toBeNull()
      expect(decoded?.agent).toBe(true)
      expect(decoded).not.toHaveProperty('zap')
    }
  })

  it('drops a Lightning address from an entry that is not an agent, on the way out and on the way in', async () => {
    const { entry, roomId, roomKey, deviceSk } = await fixture()
    const sent = encodeRosterEvent({ ...entry, zap: 'maker@example.com' }, { roomId, roomKey, deviceSk })
    expect(JSON.parse(nip44.v2.decrypt(sent.content, roomKey))).not.toHaveProperty('zap')
    const raw = finalizeEvent({ kind: sent.kind, created_at: NOW, tags: sent.tags,
      content: nip44.v2.encrypt(JSON.stringify({ ...entry, zap: 'maker@example.com' }), roomKey) }, deviceSk)
    const decoded = decodeRosterEvent(raw, { roomId, roomKey, now: NOW })
    expect(decoded).not.toBeNull()
    expect(decoded).not.toHaveProperty('zap')
  })

  it('leaves an agent entry without an address byte-identical to one from before the field existed', async () => {
    const { entry, roomId, roomKey, deviceSk } = await fixture()
    const sent = encodeRosterEvent({ ...entry, agent: true }, { roomId, roomKey, deviceSk })
    expect(nip44.v2.decrypt(sent.content, roomKey)).not.toContain('zap')
  })

  it('accepts only an honest `true`; anything else is a person', async () => {
    // The flag decides what a member sends this device, so a looser
    // implementation's `1` or `"yes"` must not read as one.
    const { roomId, roomKey, deviceSk, entry } = await fixture()
    for (const hostile of ['yes', 1, {}, [], 'true', false]) {
      const event = encodeRosterEvent({ ...entry, agent: hostile } as unknown as RosterEntry, { roomId, roomKey, deviceSk })
      const decoded = decodeRosterEvent(event, { roomId, roomKey, now: NOW })
      expect(decoded, `agent=${JSON.stringify(hostile)}`).not.toBeNull()
      expect(decoded, `agent=${JSON.stringify(hostile)}`).not.toHaveProperty('agent')
    }
  })
})
