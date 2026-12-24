// This describes the offerer's view. No device or publication
// identifiers are required to check an operator's transport.
interface Direction {
  readonly video: boolean
  readonly local: boolean
}

/** Trial exchanges complete, non-trickle descriptions. Check both sides
 * before allowing the answer into WebRTC, including operator-signed SDP. */
export function relayOnly(sdp: string): boolean {
  if (typeof sdp !== 'string' || sdp.length > 1_048_576) return false
  const candidates = sdp.split(/[\r\n]+/).map(s => s.trim()).filter(s => /^a=candidate:/i.test(s))
  return candidates.length > 0 && candidates.every(s => {
    const fields = s.split(/\s+/)
    return fields[6] === 'typ' && fields[7] === 'relay'
  })
}

/** Have lost sound sent again, as lost pictures are. No browser offers that
 * by itself for Opus, but each does it once both descriptions say so. */
export function repairSound(offer: string): string {
  return offer.split(/(?=^m=)/m).map(section => {
    const type = section.startsWith('m=audio ') && /^a=rtpmap:(\d+) opus\/48000\/2\r?$/im.exec(section)?.[1]
    return !type || new RegExp(`^a=rtcp-fb:${type} nack\\r?$`, 'm').test(section) ? section
      : section.replace(/^(a=rtpmap:\d+ opus\/48000\/2)(\r?\n)/im, `$1$2a=rtcp-fb:${type} nack$2`)
  }).join('')
}

/** Whether a peer still stands by the offer it released. Gathering may go on
 * after that and add relay candidates, which nobody else is told of. It also
 * moves the default address of each section. Nothing else may change. */
export function sameRtpOffer(released: string, now: string | undefined): boolean {
  if (now === undefined || now === released) return now !== undefined
  const lasting = (sdp: string) => sdp.split(/\r?\n/).filter(line => !/^(?:a=(?:candidate:|end-of-candidates\s*$|rtcp:)|c=)/.test(line))
    .map(line => line.replace(/^(m=\S+ )[1-9]\d* /, '$1* ')).join('\n')
  return relayOnly(now) && lasting(released) === lasting(now)
}

function description(sdp: string, slots: readonly Direction[], retired: number, answer: boolean) {
  if (slots.length < 2 || slots.length > 68 || !Number.isSafeInteger(retired) || retired < 0 || retired > 136) return
  if (typeof sdp !== 'string' || sdp.length > 1_048_576 || /\r(?!\n)|\0/.test(sdp)) return
  const lines = sdp.trimEnd().split(/\r?\n/)
  const media: { kind: string; mid?: string; direction?: string }[] = []
  let bundle: string[] | undefined
  for (const line of lines) {
    if (!/^[a-z]=/.test(line)) return
    const current = media.at(-1)
    if (line.startsWith('m=')) {
      const section = /^m=(audio|video) ([1-9]\d{0,4}) UDP\/TLS\/RTP\/SAVPF(?: \d+)+$/.exec(line)
      if (!section || +section[2] > 65535 || media.length >= slots.length + retired) return
      media.push({ kind: section[1] })
    } else if (/^a=group:/i.test(line)) {
      if (current || bundle || !line.startsWith('a=group:BUNDLE ')) return
      bundle = line.slice('a=group:BUNDLE '.length).trim().split(/\s+/)
    } else if (/^a=mid:/i.test(line)) {
      if (!current || current.mid || !/^a=mid:[A-Za-z0-9_-]+$/.test(line)) return
      current.mid = line.slice(6)
    } else if (/^a=(sendrecv|sendonly|recvonly|inactive)/i.test(line)) {
      if (!current || current.direction) return
      current.direction = line.slice(2)
    }
  }
  if (!bundle || media.length !== slots.length + retired || bundle.length !== media.length ||
      new Set(bundle).size !== bundle.length) return
  for (const [i, section] of media.entries()) {
    if (section.mid !== bundle[i]) return
    if (i < retired) {
      if (section.direction !== 'inactive') return
    } else {
      const slot = slots[i - retired]
      if (section.kind !== (slot.video ? 'video' : 'audio') ||
          section.direction !== (slot.local !== answer ? 'sendonly' : 'recvonly')) return
    }
  }
  return media.map(m => m.kind + ':' + m.mid)
}

/** Check both descriptions before applying the answer. Only a locally
 * detached bundle may carry inert sections from a previous audience.
 * The handoff also checks those MIDs against the actual transceivers. */
export function matchesRtpLayout(slots: readonly Direction[], offer: string, answer: string, retired = 0) {
  const expected = description(offer, slots, retired, false)
  return !!expected && description(answer, slots, retired, true)?.join(' ') === expected.join(' ')
}

/** Called before applying any remote offer. The previous MIDs come from
 * the retained transport itself. Only their kinds and MIDs survive, never
 * candidate strings, signed decisions or routing identities. */
export function checkOperatorDescription(sdp: string, slots: readonly Direction[],
    retired: readonly string[], answer: boolean, expected?: readonly string[]) {
  const layout = description(sdp, slots, retired.length, answer)
  if (!layout || !relayOnly(sdp) || !retired.every((mid, i) => mid === layout[i]) ||
      (expected && (layout.length !== expected.length || !expected.every((mid, i) => mid === layout[i]))))
    throw Error('Unapproved relay description')
  return Object.freeze(layout)
}
