import {
  MIX_CONTROLS, STUDIO_LAYOUTS, STUDIO_ROLES, STUDIO_SCENES, mayMix, studioControls,
  type CallStudioState, type MixControl, type StudioMode, type StudioRole, type StudioSource,
} from '../../src/call-studio.js'
import type { RecordingVideo, VideoRecordingLayout } from './recording-video.js'
import { STUDIO_EQ, type StudioEqBand } from './studio-audio.js'
import { installStudioEqGraph } from './studio-eq-graph.js'

interface StudioPerson { participant: string; name: string; screen: boolean }
interface StudioPanelView {
  state: CallStudioState
  person: string
  mode: StudioMode
  canAssign: boolean
  owner: boolean
  people: StudioPerson[]
  ready: boolean
}
interface Hooks {
  view(): StudioPanelView | undefined
  edit(source: StudioSource, control: MixControl, value: number): Promise<void>
  assign(participant: string, role: StudioRole | null): Promise<void>
  shares(): Array<[string, string]>
  preview(layout: VideoRecordingLayout, share: string, failed: () => void): RecordingVideo
  record(previewShare?: string): Promise<void>
}

function controlReadout(control: MixControl, value: number): string {
  const { initial, unit } = MIX_CONTROLS[control]
  if ((control === 'gate' || control === 'compressor') && value === initial) return 'Off'
  const signed = (control === 'low' || control === 'mid' || control === 'high') && value > 0
  return `${signed ? '+' : ''}${value} ${unit}`.trim()
}

export function installCallStudioPanel(hooks: Hooks) {
  const dialog = document.querySelector<HTMLDialogElement>('#callStudio')!
  const status = dialog.querySelector<HTMLElement>('#callStudioStatus')!
  const sources = dialog.querySelector<HTMLSelectElement>('#studioSource')!
  const controls = dialog.querySelector<HTMLElement>('#studioControls')!
  const eqControls = dialog.querySelector<HTMLElement>('#studioEqControls')!
  const channelPanel = dialog.querySelector<HTMLDetailsElement>('#studioChannelPanel')!
  const channelList = dialog.querySelector<HTMLUListElement>('#studioChannels')!
  const roleSection = dialog.querySelector<HTMLElement>('#studioRoles')!
  const member = dialog.querySelector<HTMLSelectElement>('#studioMember')!
  const role = dialog.querySelector<HTMLSelectElement>('#studioRole')!
  const assign = dialog.querySelector<HTMLButtonElement>('#studioAssign')!
  const record = dialog.querySelector<HTMLButtonElement>('#studioRecord')!
  const previewButton = dialog.querySelector<HTMLButtonElement>('#studioPreview')!
  const previewArea = dialog.querySelector<HTMLElement>('#studioPreviewArea')!
  const previewShareLabel = dialog.querySelector<HTMLElement>('#studioPreviewShareLabel')!
  const previewShare = dialog.querySelector<HTMLSelectElement>('#studioPreviewShare')!
  const video = dialog.querySelector<HTMLVideoElement>('#studioPreviewVideo')!
  const access = dialog.querySelector<HTMLElement>('#studioAccess')!
  let anchor: HTMLElement | undefined
  let scope: CallStudioState | undefined
  let source: StudioSource = 'room'
  let renderedSource: StudioSource | undefined
  let pending = false
  let draft: { source: StudioSource; control: MixControl; value: number } | undefined
  let roleDraft: { participant: string; value: string } | undefined
  let dragging: HTMLInputElement | undefined
  let preview: RecordingVideo | undefined
  let previewKey = ''
  const eqInput = (band: StudioEqBand) => eqControls.querySelector<HTMLInputElement>(`#studio-${band}`)!
  const showEq = installStudioEqGraph(dialog.querySelector<HTMLCanvasElement>('#studioEqGraph')!, (band, value) => {
    if (!dialog.open) return
    const input = eqInput(band)
    if (input.disabled) return
    dragging = input
    input.valueAsNumber = value
    input.dispatchEvent(new Event('input'))
  }, (band, value) => {
    dragging = undefined
    if (!dialog.open) return
    if (value !== undefined && !eqInput(band).disabled) change(source, band, value)
    else refresh()
  })

  function refreshEq(): void {
    const low = eqInput('low'), mid = eqInput('mid'), high = eqInput('high')
    showEq({ low: low.valueAsNumber, mid: mid.valueAsNumber, high: high.valueAsNumber }, !low.disabled)
  }

  function closePreview(): void {
    preview?.close()
    preview = undefined
    previewKey = ''
    video.srcObject = null
    previewArea.hidden = true
    previewButton.setAttribute('aria-expanded', 'false')
    previewButton.textContent = 'Preview programme'
  }

  function options(select: HTMLSelectElement, choices: Array<[string, string]>): void {
    if (select.options.length === choices.length && choices.every(([value, label], index) =>
      select.options[index]?.value === value && select.options[index]?.text === label)) return
    const previous = select.value
    select.replaceChildren(...choices.map(([value, label]) => new Option(label, value)))
    if (choices.some(([value]) => value === previous)) select.value = previous
  }

  async function run(action: () => Promise<void>, success: string): Promise<void> {
    if (pending) return
    const current = scope
    pending = true
    status.textContent = 'Applying…'
    refresh()
    try {
      await action()
      if (scope === current) status.textContent = success
    } catch (error) {
      if (scope === current) status.textContent = error instanceof Error ? error.message : String(error)
    } finally {
      pending = false
      draft = undefined
      refresh()
    }
  }

  function change(source: StudioSource, control: MixControl, value: number): void {
    if (pending) return
    draft = { source, control, value }
    void run(() => hooks.edit(source, control, value), 'Mix updated')
  }

  function rangeEvents(input: HTMLInputElement): void {
    input.onpointerdown = () => { dragging = input }
    input.onlostpointercapture = input.onpointerup = input.onpointercancel = input.onblur = () => {
      if (dragging === input) dragging = undefined
    }
  }

  function channelRow(target: StudioSource): HTMLLIElement {
    const row = document.createElement('li')
    row.dataset.source = target
    const select = document.createElement('button')
    select.type = 'button'
    select.className = 'studioChannelSelect'
    select.onclick = () => { source = target; refresh() }
    const mute = document.createElement('button')
    mute.type = 'button'
    mute.className = 'studioChannelMute'
    mute.onclick = () => {
      const state = hooks.view()?.state
      if (state) change(target, 'mute', state.get(target, 'mute') ? 0 : 1)
    }
    const gain = document.createElement('input')
    gain.type = 'range'
    gain.min = String(MIX_CONTROLS.gain.min)
    gain.max = String(MIX_CONTROLS.gain.max)
    gain.step = '1'
    const output = document.createElement('output')
    gain.oninput = () => {
      output.textContent = controlReadout('gain', gain.valueAsNumber)
      gain.setAttribute('aria-valuetext', output.textContent)
    }
    rangeEvents(gain)
    gain.onchange = () => {
      dragging = undefined
      change(target, 'gain', gain.valueAsNumber)
    }
    row.append(select, mute, gain, output)
    return row
  }

  function refreshChannels(inputSources: Array<[StudioSource, string]>, view: StudioPanelView, mine: StudioRole | 'owner' | undefined): void {
    const rows = Array.from(channelList.children) as HTMLLIElement[]
    if (rows.length !== inputSources.length || inputSources.some(([target], index) => rows[index]?.dataset.source !== target)) {
      channelList.replaceChildren(...inputSources.map(([target]) => rows.find(row => row.dataset.source === target) ?? channelRow(target)))
    }
    const canGain = view.ready && mayMix(view.mode, mine, 'gain') && !pending
    const canMute = view.ready && mayMix(view.mode, mine, 'mute') && !pending
    inputSources.forEach(([target, label], index) => {
      const row = channelList.children[index] as HTMLLIElement
      const select = row.children[0] as HTMLButtonElement
      const mute = row.children[1] as HTMLButtonElement
      const gain = row.children[2] as HTMLInputElement
      const output = row.children[3] as HTMLOutputElement
      select.textContent = label
      select.setAttribute('aria-current', target === source ? 'true' : 'false')
      const staged = draft?.source === target ? draft : undefined
      const muted = (staged?.control === 'mute' ? staged.value : view.state.get(target, 'mute')) === 1
      const muteLabel = muted ? 'Unmute' : 'Mute'
      mute.textContent = muteLabel
      mute.setAttribute('aria-label', `${muteLabel} ${label} in mix`)
      mute.dataset.muted = String(muted)
      mute.disabled = !canMute
      gain.disabled = !canGain
      gain.setAttribute('aria-label', `Gain for ${label}`)
      if (dragging !== gain || !canGain) {
        const level = staged?.control === 'gain' ? staged.value : view.state.get(target, 'gain')
        gain.valueAsNumber = level
        output.textContent = controlReadout('gain', level)
        gain.setAttribute('aria-valuetext', output.textContent)
      }
    })
  }

  function makeControls(): void {
    dragging = undefined
    renderedSource = source
    controls.replaceChildren()
    eqControls.replaceChildren()
    const target = source
    for (const control of studioControls(target)) {
      const spec = MIX_CONTROLS[control]
      const band = control === 'low' || control === 'mid' || control === 'high' ? control : undefined
      const row = document.createElement('div')
      row.className = band ? 'studioEqBand' : 'studioControl'
      row.dataset.control = control
      const id = `studio-${control}`
      const label = document.createElement('label')
      label.htmlFor = id
      label.textContent = spec.label
      const readout = document.createElement('output')
      const input = control === 'scene' ? document.createElement('select') : document.createElement('input')
      input.id = id
      if (input instanceof HTMLSelectElement) options(input, STUDIO_SCENES.map((name, i) => [String(i), name]))
      else {
        input.type = control === 'mute' ? 'checkbox' : 'range'
        input.min = String(spec.min)
        input.max = String(spec.max)
        input.step = '1'
      }
      if (input instanceof HTMLInputElement && input.type === 'range') {
        input.oninput = () => {
          readout.textContent = controlReadout(control, input.valueAsNumber)
          input.setAttribute('aria-valuetext', readout.textContent)
          if (band) refreshEq()
        }
        rangeEvents(input)
      }
      input.onchange = () => {
        dragging = undefined
        const value = control === 'mute' ? Number((input as HTMLInputElement).checked) : Number(input.value)
        change(target, control, value)
      }
      const by = document.createElement('span')
      by.className = 'note'
      const undo = document.createElement('button')
      undo.type = 'button'
      undo.textContent = 'Undo'
      undo.setAttribute('aria-label', `Undo ${spec.label.toLowerCase()}`)
      undo.onclick = () => {
        const edit = hooks.view()?.state.edit(target, control)
        if (edit) change(target, control, edit.previous)
      }
      row.append(label, input)
      if (control !== 'mute' && control !== 'scene') row.append(readout)
      row.append(by, undo)
      if (band) {
        const frequency = document.createElement('small')
        frequency.textContent = STUDIO_EQ[band].label
        row.append(frequency)
        eqControls.append(row)
      } else controls.append(row)
    }
  }

  function refresh(): void {
    if (!dialog.open) return
    const view = hooks.view()
    if (!view || view.state !== scope) { dialog.close(); return }
    const mine = view.owner ? 'owner' : view.state.role(view.person)
    access.textContent = view.mode === 'open' ? 'Everyone in this call can change the shared mix.'
      : mine ? `Moderated room · ${mine === 'owner' ? 'Room owner' : mine}` : 'Moderated room · View only'
    const inputSources: Array<[StudioSource, string]> = [['room', 'Whole room']]
    for (const person of view.people) {
      inputSources.push([`${person.participant}:mic`, `${person.name} · microphone`])
      if (person.screen) inputSources.push([`${person.participant}:screen-audio`, `${person.name} · screen audio`])
    }
    options(sources, inputSources)
    if (!inputSources.some(([key]) => key === source)) source = 'room'
    sources.value = source
    refreshChannels(inputSources, view, mine)
    if (renderedSource !== source) makeControls()
    for (const row of dialog.querySelectorAll<HTMLElement>('#studioControls [data-control], #studioEqControls [data-control]')) {
      const control = row.dataset.control as MixControl
      const input = row.querySelector<HTMLInputElement | HTMLSelectElement>('input, select')!
      const editable = view.ready && mayMix(view.mode, mine, control)
      const edit = view.state.edit(source, control)
      const value = draft?.source === source && draft.control === control
        ? draft.value : edit?.value ?? MIX_CONTROLS[control].initial
      input.disabled = !editable || pending
      if (control === 'mute') (input as HTMLInputElement).checked = value === 1
      else if (dragging !== input || !editable) input.value = String(value)
      const output = row.querySelector('output')
      if (output && (dragging !== input || !editable)) {
        output.textContent = controlReadout(control, value)
        input.setAttribute('aria-valuetext', output.textContent)
      }
      const by = edit && view.people.find(person => person.participant === edit.by)
      row.querySelector('span')!.textContent = edit ? `Changed by ${by?.name ?? 'a room member'}` : ''
      const undo = row.querySelector('button')!
      undo.hidden = !editable || !edit || edit.value === edit.previous
      undo.disabled = pending
    }
    refreshEq()

    roleSection.hidden = view.mode !== 'moderated' || !view.canAssign
    const targets = view.people.filter(person => person.participant !== view.person &&
      view.state.role(person.participant) !== 'owner' && (view.owner || view.state.role(person.participant) !== 'admin'))
    options(member, targets.map(person => [person.participant, person.name]))
    options(role, [['', 'Participant'], ...STUDIO_ROLES.filter(value => view.owner || value !== 'admin')
      .map(value => [value, value === 'co-host' ? 'Co-host' : value[0]!.toUpperCase() + value.slice(1)] as [string, string])])
    if (roleDraft?.participant !== member.value || !Array.from(role.options).some(option => option.value === roleDraft?.value)) roleDraft = undefined
    role.value = roleDraft?.value ?? view.state.role(member.value) ?? ''
    assign.disabled = !view.ready || !member.value || pending
    record.disabled = !view.ready || pending || !mayMix(view.mode, mine, 'scene')
    if (!previewArea.hidden) {
      const layout = STUDIO_LAYOUTS[view.state.get('room', 'scene')] ?? 'gallery'
      previewShareLabel.hidden = layout !== 'screen-camera'
      if (layout === 'screen-camera') options(previewShare, [['', 'Select a screen share'], ...hooks.shares()])
      const share = layout === 'screen-camera' ? previewShare.value : ''
      const key = `${layout}:${share}`
      if (previewKey !== key) {
        preview?.close()
        preview = undefined
        video.srcObject = null
        previewKey = key
        try {
          preview = hooks.preview(layout, share, () => {
            closePreview()
            status.textContent = 'The programme preview stopped.'
          })
          video.srcObject = new MediaStream([preview.track])
        } catch (error) {
          closePreview()
          status.textContent = error instanceof Error ? error.message : String(error)
        }
      }
    }
  }

  sources.onchange = () => { source = sources.value as StudioSource; refresh() }
  member.onchange = () => {
    roleDraft = undefined
    refresh()
  }
  role.onchange = () => { roleDraft = { participant: member.value, value: role.value } }
  assign.onclick = () => {
    const participant = member.value
    const assignment = (role.value || null) as StudioRole | null
    roleDraft = undefined
    void run(() => hooks.assign(participant, assignment), 'Role update sent')
  }
  record.onclick = () => {
    // Keep an empty screen preview distinct from recording without a preview.
    const selected = !previewArea.hidden && !previewShareLabel.hidden ? previewShare.value : undefined
    void run(() => hooks.record(selected), 'Recording controls are in the call')
  }
  previewButton.onclick = () => {
    if (!previewArea.hidden) { closePreview(); return }
    status.textContent = ''
    previewArea.hidden = false
    previewButton.setAttribute('aria-expanded', 'true')
    previewButton.textContent = 'Close preview'
    refresh()
  }
  previewShare.onchange = refresh
  document.addEventListener('visibilitychange', () => { if (document.hidden) closePreview() })
  dialog.addEventListener('close', () => {
    closePreview()
    previewShare.replaceChildren()
    dragging = undefined
    roleDraft = undefined
    // The Mixer button can go while this is open; More still has it.
    const back = anchor?.getClientRects().length ? anchor : document.getElementById('callExtras')
    back?.focus({ preventScroll: true })
    scope = undefined
    anchor = undefined
  })

  return {
    open(opener: HTMLElement): void {
      const view = hooks.view()
      if (!view || dialog.open) return
      anchor = opener
      scope = view.state
      source = 'room'
      renderedSource = undefined
      status.textContent = ''
      channelPanel.open = matchMedia('(min-width: 800px)').matches
      dialog.showModal()
      dialog.scrollTop = 0
      refresh()
    },
    close() { if (dialog.open) dialog.close() },
    refresh,
    mediaError() { if (dialog.open) status.textContent = 'Some audio processing is unavailable on this device.' },
  }
}
