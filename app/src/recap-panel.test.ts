import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RecapClient } from './recap-client.js'
import { openRecapPanel } from './recap-panel.js'

// The workspace's unit tests run in Node. Stub the DOM operations used by the
// panel and leave native dialog and keyboard behaviour to the browser tests.
class Element extends EventTarget {
  private markup = ''
  private parts = new Map<string, Element>()
  id = ''
  open = false
  hidden = false
  disabled = false
  isConnected = true
  textContent = ''
  value = ''
  files: File[] = []
  onclick: (() => void) | null = null
  focus = vi.fn()
  remove = vi.fn(() => { this.isConnected = false })
  setAttribute = vi.fn()
  set innerHTML(markup: string) {
    this.markup = markup
    for (const match of markup.matchAll(/id="([^"]+)"/g)) this.parts.set(match[1], new Element())
  }
  get innerHTML() { return this.markup }
  querySelector(selector: string) { return this.parts.get(selector.slice(1)) }
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  click() { if (!this.disabled && !this.hidden) this.onclick?.() }
}

const started = 1_000
const active = { id: 'first', expires: started + 300, phase: 'open' as const }
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

function setup(overrides: Partial<RecapClient> = {}) {
  vi.useFakeTimers()
  vi.setSystemTime(started * 1_000)
  const dialog = new Element()
  let mounted = false
  const trigger = new Element()
  vi.stubGlobal('document', {
    activeElement: trigger,
    getElementById: (id: string) => mounted && dialog.isConnected && dialog.id === id ? dialog : null,
    createElement: () => dialog,
    body: { append: () => { mounted = true } },
  })
  vi.stubGlobal('window', new EventTarget())
  const client = {
    host: false,
    nodeHost: 'node.example',
    choose: vi.fn<RecapClient['choose']>(),
    handle: vi.fn<RecapClient['handle']>(),
    checkRoster: vi.fn<RecapClient['checkRoster']>(),
    needsRoster: !overrides.host,
    current: vi.fn(() => true),
    now: () => Math.floor(Date.now() / 1_000),
    view: vi.fn<RecapClient['view']>().mockResolvedValue(active),
    open: vi.fn<RecapClient['open']>().mockResolvedValue(active),
    renew: vi.fn<RecapClient['renew']>().mockResolvedValue(undefined),
    close: vi.fn<RecapClient['close']>().mockResolvedValue(undefined),
    offer: vi.fn<RecapClient['offer']>().mockResolvedValue(undefined),
    retry: vi.fn<RecapClient['retry']>().mockResolvedValue(undefined),
    canRetry: vi.fn(() => false),
    clear: vi.fn(),
    compose: vi.fn(),
    ...overrides,
  }
  const dock = { banner: new Element(), status: new Element(), resume: new Element(), closeDetails: vi.fn(), onDispose: vi.fn() }
  dock.banner.hidden = true
  openRecapPanel(client, dock)
  const get = (id: string) => dialog.querySelector(`#recap${id}`)!
  const select = (input: Element, value: string) => {
    input.value = value
    input.dispatchEvent(new Event('input'))
  }
  return { client, dialog, get, select, trigger, dock }
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('room recap dialogue', () => {
  it('shows the signed question and operator before the first request', async () => {
    const { get, dialog } = setup({ host: true })
    await advance()
    expect(get('Question').textContent).toBe('Ask the host for a human-written recap in this room only.')
    expect(get('Node').textContent).toBe('node.example')
    expect(dialog.innerHTML).toContain('even if you are the only person to ask')
    expect(dialog.innerHTML).toContain('all eight public keys')
    expect(dialog.innerHTML).toContain('Use test keys only.')
    expect(dialog.setAttribute).toHaveBeenCalledWith('aria-describedby', 'recapPilot recapQuestion recapPrivacy')
  })

  it.each(['Close', 'Escape'])('stops guest polling on %s without closing the room request', async action => {
    const { dialog, get, client } = setup()
    await advance()
    expect(client.view).toHaveBeenCalledTimes(1)
    if (action === 'Escape') dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    else get('Close').click()
    await advance(12_000)
    expect(dialog.open).toBe(false)
    expect(client.view).toHaveBeenCalledTimes(1)
    expect(client.close).not.toHaveBeenCalled()
    expect(dialog.innerHTML).toContain('Guests can stop checks with Close or Escape.')
    expect(dialog.innerHTML).toContain('anyone with the ticket can save the proof')
  })

  it('explains background checks and key custody before a guest chooses a file', async () => {
    const { dialog, get, client } = setup()
    await advance()
    expect(get('KeyField').hidden).toBe(false)
    expect(dialog.innerHTML).toContain('checks for updates even when minimised')
    expect(dialog.innerHTML).toContain('someone in the call can ask as you')
    expect(dialog.innerHTML).toContain('a saved proof can check whether your key was counted')
    expect(client.offer).not.toHaveBeenCalled()
  })

  it('lets a returning guest check a completed request without a key, offer or extra read', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue({ ...active, phase: 'check-roster' })
    const checkRoster = vi.fn<RecapClient['checkRoster']>().mockImplementationOnce(() => { throw Error('bad roster') })
      .mockReturnValue({ ...active, phase: 'verified' })
    const { get, client, select } = setup({ view, checkRoster })
    await advance()
    expect(get('Status').textContent).toContain('Check the original roster')
    expect(get('KeyField').hidden).toBe(true)
    expect(get('Offer').hidden).toBe(true)
    expect(get('CheckRoster').disabled).toBe(true)
    select(get('Roster'), 'other')
    get('CheckRoster').click()
    expect(get('Status').textContent).toContain('couldn’t be matched')
    expect(get('Roster').value).toBe('')
    select(get('Roster'), 'original')
    get('CheckRoster').click()
    expect(get('Status').textContent).toBe('Three verified requests for a recap.')
    expect(get('Roster').value).toBe('')
    expect(get('CheckRoster').hidden).toBe(true)
    expect(checkRoster).toHaveBeenLastCalledWith(active.id, 'original')
    expect(client.offer).not.toHaveBeenCalled()
    expect(view).toHaveBeenCalledTimes(1)
  })

  it.each([['unsupported', 'unavailable on this node'], ['too-late', 'five minutes']] as const)(
    'leaves the open action hidden and stops polling when %s', async (reason, copy) => {
      const view = vi.fn<RecapClient['view']>().mockResolvedValue(reason)
      const { get } = setup({ host: true, view })
      await advance(12_000)
      expect(get('Status').textContent).toContain(copy)
      expect(get('Open').hidden).toBe(true)
      expect(view).toHaveBeenCalledTimes(1)
    })

  it('asks a freshly admitted guest for just the local key and has no keeper controls', async () => {
    const { client, get, select } = setup({ needsRoster: false })
    await advance()
    expect(get('RosterField').hidden).toBe(true)
    expect(get('Minimise').hidden).toBe(true)
    const key = new File(['key'], 'enrolment.txt')
    get('Key').files = [key]
    select(get('Key'), key.name)
    get('Offer').click()
    await advance()
    expect(client.offer).toHaveBeenCalledWith(active.id, '', key, expect.any(AbortSignal))
  })

  it('lets the keeper continue the call, renews while minimised and returns to the same verified request', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const { client, dialog, get, select, dock } = setup({ host: true, view })
    await advance()
    select(get('Key'), 'enrolment.txt')
    get('Minimise').click()
    expect(get('Key').value).toBe('')
    expect(dialog.open).toBe(false)
    expect(dock.closeDetails).toHaveBeenCalled()
    expect(dock.banner.hidden).toBe(false)
    expect(dock.status.textContent).toContain('Recap request open')
    await advance(20_000)
    expect(client.renew).toHaveBeenCalledExactlyOnceWith(active.id, expect.any(AbortSignal))
    expect(client.close).not.toHaveBeenCalled()
    view.mockResolvedValue({ ...active, phase: 'verified' })
    await advance(6_000)
    expect(dock.status.textContent).toBe('Three verified requests for a recap.')
    expect(dialog.open).toBe(false)
    expect(client.compose).not.toHaveBeenCalled()
    dock.resume.click()
    expect(dialog.open).toBe(true)
    expect(dock.banner.hidden).toBe(true)
    get('Write').click()
    await advance()
    expect(client.close).toHaveBeenCalledExactlyOnceWith(active.id)
    expect(client.compose).toHaveBeenCalledTimes(1)
  })

  it('ends the minimised request when the keeper leaves the call', async () => {
    const current = vi.fn(() => true)
    const { client, dialog, get, dock } = setup({ host: true, current })
    await advance()
    get('Minimise').click()
    current.mockReturnValue(false)
    await advance(30_000)
    expect(dock.banner.hidden).toBe(true)
    expect(dock.status.textContent).toBe('')
    expect(dialog.isConnected).toBe(false)
    expect(client.close).toHaveBeenCalledExactlyOnceWith(active.id)
    expect(client.renew).not.toHaveBeenCalled()
  })

  it('removes the verified prompt from the call on a failed check and at expiry', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce({ ...active, phase: 'verified' })
      .mockRejectedValue(new Error())
    const { client, get, dock } = setup({ host: true, view })
    await advance()
    get('Minimise').click()
    await advance(6_000)
    expect(dock.status.textContent).toContain('couldn’t be checked')
    await advance(294_000)
    expect(dock.status.textContent).toBe('The recap request has closed.')
    dock.resume.click()
    expect(get('Write').hidden).toBe(true)
    expect(client.compose).not.toHaveBeenCalled()
  })

  it('requires both local inputs for a member and reports only their own acknowledgement', async () => {
    const { client, dialog, get, select } = setup()
    await advance()
    expect(dialog.innerHTML).toContain('The room operator sees each request')
    expect(get('Open').hidden).toBe(true)
    expect(get('Offer').disabled).toBe(true)
    const key = new File(['key'], 'enrolment.json')
    get('Key').files = [key]
    select(get('Key'), key.name)
    expect(get('Offer').disabled).toBe(true)
    select(get('Roster'), 'private roster')
    get('Offer').click()
    await advance()
    expect(client.offer).toHaveBeenCalledWith(active.id, 'private roster', key, expect.any(AbortSignal))
    expect(get('Roster').value).toBe('')
    expect(get('Key').value).toBe('')
    expect(get('Status').textContent).toBe('Your request was received.')
    expect(get('Write').hidden).toBe(true)
    expect(get('Decline').hidden).toBe(true)
  })

  it('shows an unconfirmed offer and retries the saved submission without the input secrets', async () => {
    const offer = vi.fn<RecapClient['offer']>().mockRejectedValue(new Error('unsafe server detail'))
    const canRetry = vi.fn(() => offer.mock.calls.length > 0)
    const { client, get, select } = setup({ offer, canRetry })
    await advance()
    get('Key').files = [new File(['key'], 'enrolment.json')]
    select(get('Key'), 'enrolment.json')
    select(get('Roster'), 'private roster')
    get('Offer').click()
    await advance()
    expect(get('Status').textContent).toBe('Your request is unconfirmed. Retry to send the same request.')
    expect(get('Roster').value).toBe('')
    expect(get('Retry').hidden).toBe(false)
    get('Retry').click()
    await advance()
    expect(client.retry).toHaveBeenCalledWith(active.id, expect.any(AbortSignal))
    expect(get('Status').textContent).toBe('Your request was received.')
  })

  it('renews a host round, stops on Escape, and recovers from a failed cancellation', async () => {
    const close = vi.fn<RecapClient['close']>().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined)
    const { client, dialog, get, trigger } = setup({ host: true, close })
    await advance(20_000)
    expect(client.renew).toHaveBeenCalledExactlyOnceWith(active.id, expect.any(AbortSignal))
    expect(get('RosterField').hidden).toBe(true)
    const escape = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(escape)
    await advance()
    expect(escape.defaultPrevented).toBe(true)
    expect(close).toHaveBeenCalledExactlyOnceWith(active.id)
    expect(dialog.open).toBe(true)
    expect(get('RetryClose').hidden).toBe(false)
    await advance(25_000)
    expect(client.renew).toHaveBeenCalledTimes(1)
    get('RetryClose').click()
    await advance()
    expect(close).toHaveBeenCalledTimes(2)
    expect(client.clear).toHaveBeenCalled()
    expect(dialog.open).toBe(false)
    expect(trigger.focus).toHaveBeenCalled()
  })

  it('requires a verified result for a host to end the round and open an unsent draft', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const { client, get } = setup({ host: true, view })
    await advance()
    expect(get('Write').hidden).toBe(true)
    view.mockResolvedValue({ ...active, phase: 'verified' })
    await advance(6_000)
    expect(get('Status').textContent).toBe('Three verified requests for a recap.')
    expect(get('Write').hidden).toBe(false)
    expect(get('Decline').hidden).toBe(false)
    expect(client.clear).not.toHaveBeenCalled()
    await advance(14_000)
    expect(client.renew).toHaveBeenCalledExactlyOnceWith(active.id, expect.any(AbortSignal))
    expect(client.compose).not.toHaveBeenCalled()
    get('Write').click()
    await advance()
    expect(client.close).toHaveBeenCalledExactlyOnceWith(active.id)
    expect(client.compose).toHaveBeenCalledTimes(1)
  })

  it('keeps the third member’s acknowledgement when the verified result arrives', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const offer = vi.fn<RecapClient['offer']>().mockImplementation(async () => {
      view.mockResolvedValue({ ...active, phase: 'verified' })
    })
    const { get, select } = setup({ view, offer })
    await advance()
    get('Key').files = [new File(['key'], 'enrolment.json')]
    select(get('Key'), 'enrolment.json')
    select(get('Roster'), 'private roster')
    get('Offer').click()
    await advance()
    expect(get('Status').textContent).toBe('Your request was received.')
    expect(get('Result').textContent).toBe('Three verified requests for a recap.')
    expect(get('Result').hidden).toBe(false)
    expect(get('Write').hidden).toBe(true)
  })

  it('confirms a lost third reply from the proof without asking for another submission', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const offer = vi.fn<RecapClient['offer']>().mockImplementation(async () => {
      view.mockResolvedValue({ ...active, phase: 'verified', included: true })
      throw Error('Lost reply')
    })
    const { get, select } = setup({ view, offer, needsRoster: false })
    await advance()
    get('Key').files = [new File(['key'], 'enrolment.txt')]
    select(get('Key'), 'enrolment.txt')
    get('Offer').click()
    await advance()
    expect(get('Status').textContent).toBe('Your request was received.')
    expect(get('Result').textContent).toBe('Three verified requests for a recap.')
    expect(get('Retry').hidden).toBe(true)
    expect(offer).toHaveBeenCalledTimes(1)
  })

  it('declines without starting a draft and stops renewing', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue({ ...active, phase: 'verified' })
    const { client, get, dialog } = setup({ host: true, view })
    await advance()
    get('Decline').click()
    await advance(30_000)
    expect(client.close).toHaveBeenCalledExactlyOnceWith(active.id)
    expect(client.compose).not.toHaveBeenCalled()
    expect(client.renew).not.toHaveBeenCalled()
    expect(dialog.open).toBe(false)
  })

  it('disables the verified prompt on a failed refresh and removes it at the deadline', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce({ ...active, phase: 'verified' })
      .mockRejectedValue(new Error('Offline'))
    const { client, get } = setup({ host: true, view })
    await advance(6_000)
    expect(get('Write').disabled).toBe(true)
    expect(get('Status').textContent).toContain('couldn’t be checked')
    await advance(294_000)
    expect(get('Write').hidden).toBe(true)
    expect(get('Status').textContent).toBe('The recap request has closed.')
    expect(client.compose).not.toHaveBeenCalled()
  })

  it('finishes after the host lease lapses when cancellation is unconfirmed', async () => {
    const close = vi.fn<RecapClient['close']>().mockRejectedValue(new Error())
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const { client, dialog, get } = setup({ host: true, close, view })
    await advance()
    get('Close').click()
    await advance()
    expect(get('RetryClose').hidden).toBe(false)
    expect(get('Status').textContent).toContain('The request may already be closed while the node finishes cleanup.')
    view.mockResolvedValue(null)
    await advance(60_000)
    expect(client.renew).not.toHaveBeenCalled()
    expect(dialog.open).toBe(false)
    expect(client.compose).not.toHaveBeenCalled()
  })

  it('aborts outstanding requests and cancels the host round when the call changes', async () => {
    const current = vi.fn(() => true)
    const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce(active)
      .mockImplementation(() => new Promise(() => {}))
    const { client, dialog } = setup({ host: true, current, view })
    await advance(6_000)
    const refreshSignal = view.mock.lastCall![0]
    current.mockReturnValue(false)
    await advance(1_000)
    expect(refreshSignal.aborted).toBe(true)
    expect(dialog.open).toBe(false)
    expect(client.clear).toHaveBeenCalled()
    expect(client.close).toHaveBeenCalledExactlyOnceWith(active.id)
  })

  it('clears the original inputs and keeps a replacement round out of the open panel', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue(active)
    const { client, get, select } = setup({ view })
    await advance()
    select(get('Roster'), 'private roster')
    view.mockResolvedValue({ ...active, id: 'new', phase: 'verified' })
    await advance(6_000)
    expect(client.clear).toHaveBeenCalled()
    expect(get('Roster').value).toBe('')
    expect(get('Offer').hidden).toBe(true)
    expect(get('Status').textContent).toBe('The recap request has changed. Close and reopen this panel to see the current request.')
  })
})

describe('collective requests', () => {
  it('requires a deliberate selection before showing enrolment inputs', async () => {
    const view = vi.fn<RecapClient['view']>().mockResolvedValue({ ...active, phase: 'choose' })
    const choose = vi.fn<RecapClient['choose']>().mockReturnValue({ ...active, choice: 'recap' })
    const { get, dialog } = setup({ collective: true, view, choose })
    await advance()
    expect(dialog.innerHTML).toContain('Five keys for a secret ballot')
    expect(get('Question').textContent).toContain('Choose a request')
    expect(get('Inputs').hidden).toBe(true)
    expect(get('Offer').hidden).toBe(true)
    get('Pickrecap').click()
    expect(get('Inputs').hidden).toBe(false)
    expect(get('Offer').textContent).toContain('Written recap')
  })

  it('shows independent prompts, clears key inputs on change and leaves other choices open after a draft', async () => {
    const first = { ...active, choice: 'recap' as const, ready: ['break' as const], handled: [] }
    const selected = { ...first, choice: 'break' as const, phase: 'verified' as const }
    const done = { ...selected, ready: [], handled: ['break' as const] }
    const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce(first).mockResolvedValue(done)
    const choose = vi.fn<RecapClient['choose']>().mockReturnValueOnce(selected).mockReturnValue(done)
    const handle = vi.fn<RecapClient['handle']>().mockResolvedValue(undefined)
    const { get, client, dock } = setup({ host: true, collective: true, view, choose, handle })
    await advance()
    expect(get('Pickbreak').textContent).toContain('Ready')
    expect(get('Pickballot').textContent).toContain('5 keys')
    expect(get('Write').hidden).toBe(true)
    get('Key').value = 'private'
    get('Pickbreak').click()
    expect(get('Question').textContent).toContain('five-minute break')
    expect(get('Key').value).toBe('')
    expect(get('Write').hidden).toBe(false)
    get('Write').click()
    await advance()
    expect(handle).toHaveBeenCalledWith(active.id, 'break', expect.any(AbortSignal))
    expect(client.compose).toHaveBeenCalledWith('break')
    expect(client.close).not.toHaveBeenCalled()
    expect(dock.banner.hidden).toBe(false)
    dock.resume.click()
    expect(get('Write').hidden).toBe(true)
    expect(get('Decline').hidden).toBe(true)
  })

  it('does not fill a draft when a competing tab handles a prompt first', async () => {
    const ballot = { ...active, choice: 'ballot' as const, phase: 'verified' as const, ready: ['ballot' as const] }
    const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce(ballot).mockResolvedValue({ ...ballot, ready: [], handled: ['ballot'] })
    const { get, client } = setup({ host: true, collective: true, view, handle: vi.fn().mockRejectedValue(Error('conflict')) })
    await advance()
    expect(get('Write').hidden).toBe(false)
    get('Write').click()
    await advance()
    expect(client.compose).not.toHaveBeenCalled()
    expect(get('Write').hidden).toBe(true)
    expect(get('Status').textContent).toContain('handled')
  })
})

it('distinguishes a receipt from inclusion and names the choice before confirming', async () => {
  const ballot = { ...active, choice: 'ballot' as const, ready: [] }
  const view = vi.fn<RecapClient['view']>().mockResolvedValueOnce(ballot)
    .mockResolvedValue({ ...ballot, phase: 'verified', included: false, ready: ['ballot'] })
  const { get, select } = setup({ view, collective: true, needsRoster: false })
  await advance()
  expect(get('Offer').textContent).toContain('Secret ballot')
  get('Key').files = [new File(['key'], 'enrolment.txt')]
  select(get('Key'), 'enrolment.txt')
  get('Offer').click()
  await advance()
  expect(get('Status').textContent).toContain('outside')
  expect(get('Offer').hidden).toBe(true)
})
