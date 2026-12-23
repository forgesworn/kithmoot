import { expect, it } from 'vitest'
import type { ParticipantView } from '../src/session.js'
import type { RtpEndpoint } from '../src/realtime/rtp-admission.js'
import { rtpMediaRoles } from '../app/src/forwarded-rtp-audio.js'

function room() {
  const members: RtpEndpoint[] = []
  const people: ParticipantView[] = ['self', 'guest'].map(participant => {
    const devices = [participant + '-phone', participant + '-computer']
    const view: ParticipantView = { participant, devices, mic: devices[0], monitor: devices[1],
      call: { id: 'call', since: 1, devices }, tracks: [], sids: {}, callJoins: {} }
    for (const device of devices) {
      const tracks = { mic: device, screen: device + '-video', 'screen-audio': device + '-sound' }
      const sid = view.sids![device] = device + '-session'
      const join = view.callJoins![device] = device + '-join'
      const presenter = device === devices[1]
      members.push({ device, participant, sid, join, profile: 'signed-rtp-v1', tracks: presenter ? tracks : { mic: device } })
      for (const role of ['mic', 'screen', 'screen-audio'] as const)
        view.tracks.push({ device, role, trackId: 'different-' + role })
    }
    return view
  })
  return { people, members, read: (device = 'self-computer') => rtpMediaRoles(device, 'call', members, people) }
}

it('follows independent microphone and monitor claims without sibling echo or unauthorised sound', () => {
  const { people: [self, guest], read } = room()
  expect(read().screens).toEqual([{ id: 'guest-computer-video', reference: 'different-screen' }])
  expect(read('self-phone').screens.map(row => row.id)).toEqual(['self-computer-video', 'guest-computer-video'])
  expect(read()).toMatchObject({ microphoneOwner: false, monitorOwner: true, audible: ['guest-phone', 'guest-computer-sound'] })
  expect(read('self-phone')).toMatchObject({ microphoneOwner: true, monitorOwner: false, audible: [] })
  const talk = guest.tracks[0]
  talk.muted = true
  expect(read().audible).toEqual(['guest-computer-sound'])
  guest.mic = 'guest-computer'
  expect(read().audible).toEqual(['guest-computer', 'guest-computer-sound'])
  guest.tracks = guest.tracks.filter(t => t.role !== 'screen')
  expect(read().screens).toEqual([])
  expect(read().audible).toEqual(['guest-computer'])
  self.monitor = 'self-phone'
  expect(read().audible).toEqual([])
  expect(read('self-phone').audible).toEqual(['guest-computer'])
})

it('withholds ambiguous adverts and refuses a changed join even after a switch of speakers', () => {
  const { people, read } = room()
  const guest = people[1]
  guest.tracks.push({ ...guest.tracks[0], muted: true })
  expect(read().audible).toEqual(['guest-computer-sound'])
  guest.callJoins!['guest-phone'] = 'replacement'
  expect(() => read('self-phone')).toThrow('Stale')
  people.push(guest)
  expect(() => read()).toThrow('Ambiguous')
})
