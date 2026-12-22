import './call-layout.css'
import {
  ActiveSpeaker, GalleryShape, StripOrder, CORNER_KEY, HIDE_NO_VIDEO_KEY, HIDE_SELF_KEY, MAX_PORTRAIT_GALLERY_CROP, VIEW_KEY,
  cameraVote, effectiveMode, fitGroupClearOfPreview, fitRect, frameCameraGroup, initialsOf, layoutCall, loadPrefs, nearestCorner, nextCorner, pictureRect, savePref, splitAxis,
  type CallView, type LayoutPrefs, type LayoutResult, type Rect, type ShareInput,
} from './call-layout.js'
import { GalleryPages, galleryPaging } from './gallery-pages.js'

/**
 * The call stage on a desktop-sized window: measures the room, asks
 * `call-layout.ts` where everything goes, and writes the answer on.
 *
 * Nothing here creates, moves or removes a `<video>` or `<audio>`. They
 * belong to `render()` in main.ts and to the liveness rules beside it, which
 * treat a picture that has left its own device's holder as gone, and a
 * media element taken out of the document is paused by the browser. So the
 * tiles are placed where they already are: each person's tile is positioned
 * absolutely inside `#room`, and a shared screen, which lives in its owner's
 * tile, is positioned from there onto the stage.
 *
 * The gallery's camera mix sets the row height and page size. An upright
 * camera narrows its card within its row, while a sustained change in
 * the whole mix can reflow the grid (`GalleryShape`).
 *
 * The phone call tab uses the same bounded stage inside its compact shell.
 */

/** The standard desktop breakpoint for the bounded picture layout. */
export const DESKTOP_STAGE = '(min-width: 701px) and (min-height: 541px)'

/** Viewports that use the dedicated call tab in the compact shell. */
const COMPACT_STAGE = '(max-width: 700px), (orientation: landscape) and (max-height: 540px) and (max-width: 1024px)'

/** A spoken "X is speaking" at most this often. */

interface Person {
  box: HTMLElement
  id: string
  name: string
  self: boolean
  cameras: HTMLVideoElement[]
  shares: HTMLVideoElement[]
  onCall: boolean
}

const LAYOUT_ATTR = 'data-call-layout'
/** Use the compact label when the tile has fewer than ten ems of space. */
const NARROW_LABEL_EM = 10
const FEATURED_NAME_CLEARANCE_EM = 2.5

function pictureAspect(video: HTMLVideoElement): number | undefined {
  if (video.dataset.handoffAspect) return Number(video.dataset.handoffAspect)
  if (video.videoWidth > 0 && video.videoHeight > 0) return video.videoWidth / video.videoHeight
}

export interface CallStage {
  /** Navigation retains the same owner; a different call starts fresh. */
  setScope(scope: string): void
  /** Lays the room out again now. */
  refresh(): void
  dispose(): void
}

export function installCallStage(room: HTMLElement, host: HTMLElement, storage: Storage = localStorage,
  onOffPage?: (participants: string[]) => void): CallStage {
  const prefs: LayoutPrefs = loadPrefs(storage)
  const media = matchMedia(DESKTOP_STAGE)
  const compactStage = matchMedia(COMPACT_STAGE)
  let speaker = new ActiveSpeaker()
  let stripOrder = new StripOrder()
  let view: CallView = prefs.view
  let dockedView = false, beforeDock: CallView | undefined
  let knownShares = new Set<string>()
  let pinned: string | undefined
  let last: LayoutResult | undefined
  let rootFontSize = 0
  let dragging = false
  let queued = 0
  let recheck: ReturnType<typeof setTimeout> | undefined
  const styled = new Set<HTMLVideoElement>()
  const pages = new GalleryPages()
  let galleryShape = new GalleryShape()
  let shapeSignature: string | undefined
  let shownBefore: Set<string> | undefined
  let pagerHeight = 76
  const pausedVideos = new Set<HTMLVideoElement>()
  let scope: string | undefined

  const bar = buildToolbar()
  host.insertBefore(bar.root, room)
  const pager = buildPager()
  host.insertBefore(pager.root, room)

  const schedule = (): void => {
    if (queued) return
    queued = requestAnimationFrame(() => { queued = 0; apply() })
  }

  function people(): Person[] {
    const out: Person[] = []
    for (const [index, child] of [...room.children].entries()) {
      if (!(child instanceof HTMLElement) || !child.classList.contains('participant')) continue
      const name = child.dataset.name || child.querySelector('h3 .name')?.textContent || 'Somebody'
      out.push({
        box: child,
        id: child.dataset.participant ?? `tile-${index}`,
        name,
        self: child.dataset.self === 'true',
        // Empty fixed-slot receivers need a rendered sink to start decoding,
        // but must not take half of a real camera's slot while they wait.
        cameras: [...child.querySelectorAll<HTMLVideoElement>(':scope > .media > video:not(.screenPreview):not(.awaitingFrame)')],
        shares: [...child.querySelectorAll<HTMLVideoElement>(':scope > .media > video.screenPreview:not(.awaitingFrame)')],
        onCall: child.classList.contains('onCall'),
      })
    }
    return out
  }

  function apply(): void {
    for (const paused of pausedVideos) if (!paused.isConnected) pausedVideos.delete(paused)
    // A replacement stream can inherit its old sink's off-page pause. Let
    // pending sinks decode their first frame before deciding whether their
    // camera/share belongs on this page; otherwise they can never become
    // eligible for layout again.
    for (const video of room.querySelectorAll<HTMLVideoElement>('video.awaitingFrame')) pageVideo(video, false)
    const everyone = people()
    // Voice-only calls keep the tiles mounted for audio but collapse their
    // gallery. The speaking label lives in the visible call bar, so update
    // it even when the gallery has no measurable width or height.
    const talking = everyone.filter(person => !person.self && person.box.classList.contains('speaking'))
    renderSpeaking(talking)
    const anyPicture = everyone.some(person => person.cameras.length > 0 || person.shares.length > 0)
    if ((!anyPicture && !everyone.some(person => person.onCall)) || !room.isConnected) {
      onOffPage?.([])
      return clear(everyone)
    }
    if (room.closest('[data-gallery-collapsed]')) {
      onOffPage?.(everyone.filter(person => !person.self).map(person => person.id))
      for (const person of everyone) for (const video of [...person.cameras, ...person.shares]) pageVideo(video, true)
      return
    }
    const shown = everyone.filter(person => (person.onCall || person.cameras.length > 0 || person.shares.length > 0)
      && (!prefs.hideSelf || !person.self) && (!prefs.hideNoVideo || person.cameras.length > 0))
    if (pinned !== undefined && !everyone.some(person => person.id === pinned && person.onCall)) pinned = undefined
    const visiblePin = shown.some(person => person.id === pinned) ? pinned : undefined
    const speaking = new Set(shown.filter(person => person.box.classList.contains('speaking')).map(person => person.id))
    const now = performance.now()
    const lead = stripOrder.update(speaking, visiblePin, now, new Set(shown.map(person => person.id)))
    const galleryPriority = lead.first.map(id => `p:${id}`)
    const focused = document.activeElement
    const focusedPerson = shown.find(person => person.box.contains(focused))
    const focusedPersonKey = focusedPerson ? `p:${focusedPerson.id}` : undefined
    if (recheck) { clearTimeout(recheck); recheck = undefined }

    const compact = !media.matches && compactStage.matches
      && document.querySelector('html[data-call-bar] #roomArea[data-mobile-view="call"]') !== null
    room.toggleAttribute('data-compact-stage', compact)
    // A wide, short window still bounds its live stage beside the conversation.
    if (!media.matches && !compact && !document.documentElement.hasAttribute('data-call-first')) {
      clear(everyone, true)
      if (lead.recheckIn !== undefined) recheck = setTimeout(schedule, lead.recheckIn + 20)
      pages.update(shown.map(person => `p:${person.id}`), window.innerWidth < 600 ? 2 : 4, galleryPriority, focusedPersonKey)
      const visible = new Set(pages.visible)
      onOffPage?.(shown.filter(p => !visible.has(`p:${p.id}`)).map(p => p.id))
      for (const person of everyone) {
        const hidden = !visible.has(`p:${person.id}`)
        setAttr(person.box, 'data-gallery-off-page', hidden ? '' : null)
        for (const video of [...person.cameras, ...person.shares]) pageVideo(video, hidden)
      }
      setAttr(room, 'data-gallery-paged', pages.pages > 1 ? '' : null)
      renderPager(true, talking)
      return
    }
    room.removeAttribute('data-gallery-paged')
    for (const person of everyone) person.box.removeAttribute('data-gallery-off-page')
    // Enable the desktop sizing rules before measuring and place the tiles
    // in the same frame. Otherwise the live videos briefly have no boxes
    // when the window crosses back into the desktop layout.
    if (!room.hasAttribute('data-layout')) room.setAttribute('data-layout', 'gallery')
    bar.root.hidden = false
    // How far down the page the stage starts, for the height rule in
    // call-layout.css: a browser tab has no fixed height to divide, so the
    // stage takes what is left of the window below the call bar.
    const top = `${Math.max(0, Math.round(room.getBoundingClientRect().top + window.scrollY))}px`
    setStyle(room, '--call-stage-top', top)
    const width = room.clientWidth
    let height = room.clientHeight
    if (width === 0) return
    rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    const narrowLabelWidth = NARROW_LABEL_EM * rootFontSize

    const shares: (ShareInput & { video: HTMLVideoElement; owner: Person })[] = []
    for (const person of everyone) {
      for (const [i, video] of person.shares.entries()) {
        const aspect = pictureAspect(video)
        shares.push({ id: `${person.id}#${video.dataset.shareDevice ?? i}`, aspect, video, owner: person })
      }
    }
    if (shown.length === 0 && shares.length === 0) shown.push(...everyone)

    // Somebody else's share starting puts it on the stage; the last one
    // ending hands the room back to whatever this device was using before.
    // This device's own share never takes the stage by itself: the sharer
    // is looking at what they share, and a stage-sized copy of their own
    // window, captured, is a picture of itself inside itself.
    // A docked call, or one under the room's own board, is a bounded strip:
    // everyone in a gallery, and nobody's share taking the strip over.
    const docked = document.documentElement.hasAttribute('data-call-docked') || document.documentElement.hasAttribute('data-call-board')
    if (docked !== dockedView) {
      if (docked) {beforeDock = view; view = 'gallery'}
      else {view = beforeDock ?? prefs.view; beforeDock = undefined}
      dockedView = docked
    }
    // Retain the shares already on stage in their order when another comes in.
    const previousShareOrder = new Map([...knownShares].map((id, index) => [id, index]))
    shares.sort((a, b) => (previousShareOrder.get(a.id) ?? shares.length) - (previousShareOrder.get(b.id) ?? shares.length))
    const shareIds = new Set(shares.map(share => share.id))
    if (!docked && shares.some(share => !share.owner.self && !knownShares.has(share.id))) view = 'share'
    if (shareIds.size === 0 && view === 'share') view = prefs.view
    knownShares = shareIds

    const shownIds = new Set(shown.map(person => person.id))
    const candidates = shown.filter(person => !person.self).map(person => person.id)
    const active = speaker.update(speaking, candidates, now)
    const wait = Math.min(active.recheckIn ?? Infinity, lead.recheckIn ?? Infinity)
    if (wait !== Infinity) recheck = setTimeout(schedule, wait + 20)

    // The shape of every gallery tile, decided in every mode so the answer
    // is ready when the view returns to Gallery. Every person in the gallery
    // votes, on every page, so turning a page never reshapes anything.
    const decodedCameras = new Map(everyone.map(person => [person.id,
      person.cameras.map(pictureAspect).filter(aspect => aspect !== undefined),
    ]))
    const cameraAspects = new Map<string, number>()
    const cameraOff = new Set<string>()
    const cameraGroups = new Map<string, number[]>()
    const votes = { upright: 0, wide: 0 }
    for (const person of shown) {
      if (person.cameras.length === 0) cameraOff.add(person.id)
      const decoded = decodedCameras.get(person.id)!
      if (decoded.length === 0 || decoded.length !== person.cameras.length) continue
      if (decoded.length === 1) cameraAspects.set(person.id, decoded[0]!)
      else cameraGroups.set(person.id, decoded)
      const vote = cameraVote(decoded)
      if (vote) votes[vote]++
    }
    const signature = [view, docked, width, height, prefs.hideSelf, prefs.hideNoVideo, [...shownIds].join(), shares.map(share => share.id).join()].join('|')
    const reflow = signature !== shapeSignature
    const joined = shownBefore !== undefined && [...shownIds].some(id => !shownBefore!.has(id))
    shapeSignature = signature
    shownBefore = shownIds
    const decided = galleryShape.update(votes, now, { reflow, joined })
    // Two portrait cards across fit a phone held upright. Landscape
    // cards would either put everyone in one column or shrink the faces.
    const uprightPhone = compact && window.innerHeight > window.innerWidth
    const shape = uprightPhone ? 'upright' : decided.shape
    if (decided.recheckIn !== undefined) {
      if (recheck) clearTimeout(recheck)
      recheck = setTimeout(schedule, Math.min(wait, decided.recheckIn) + 20)
    }

    const self = shown.find(person => person.self)
    const mode = effectiveMode({ view, people: shown.map(person => person.id), self: self?.id, shares, compact: docked })
    let gallery: Parameters<typeof layoutCall>[0]['gallery']
    if (mode === 'gallery') {
      if (!pager.root.hidden) pagerHeight = Math.round(pager.root.getBoundingClientRect().height + (parseFloat(getComputedStyle(pager.root).marginTop) || 0) + (parseFloat(getComputedStyle(pager.root).marginBottom) || 0)) || pagerHeight
      const tiles = shown.length + shares.length
      const size = docked && pages.count
        ? pages.size
        : galleryPaging(width, height, tiles, shape, { showing: !pager.root.hidden, height: pagerHeight })
      const focusedShare = focused instanceof HTMLButtonElement && focused.classList.contains('shareExpand')
        ? shares.find(share => share.owner.box === focused.parentElement && share.video.dataset.shareDevice === focused.dataset.shareDevice)
        : undefined
      const focusedTile = focusedShare ? `s:${focusedShare.id}` : focusedPersonKey
      pages.update([...shown.map(person => `p:${person.id}`), ...shares.map(share => `s:${share.id}`)], size, galleryPriority, focusedTile)
      gallery = {
        people: pages.visible.filter(id => id.startsWith('p:')).map(id => id.slice(2)),
        shares: pages.visible.filter(id => id.startsWith('s:')).map(id => id.slice(2)),
        capacity: Math.min(tiles, size),
      }
    }
    // The pager takes space from the compact and desktop stages. Size all
    // pictures against the stage that will paint, including that change.
    renderPager(mode === 'gallery', talking)
    height = room.clientHeight
    if (height === 0) return
    const out = layoutCall({
      width,
      height,
      view,
      people: shown.map(person => person.id),
      cameraAspects,
      cameraOff,
      cameraGroups,
      self: self?.id,
      shares,
      gallery,
      compact: docked,
      galleryShape: shape,
      featured: visiblePin ?? active.current,
      selfCorner: prefs.corner,
      stripFirst: lead.first,
      scroll: { x: room.scrollLeft, y: room.scrollTop },
    })
    // A person can own several cameras. Use layout membership, even
    // before the first frame, so paging back can always restore them.
    const hiddenCameras = new Set(shown.filter(person => {
      const rect = out.people.get(person.id)
      if (!rect) return true
      if (out.mode === 'gallery' || shown.length <= 2) return false
      return rect.x + rect.width <= room.scrollLeft || rect.y + rect.height <= room.scrollTop ||
        rect.x >= room.scrollLeft + width || rect.y >= room.scrollTop + height
    }).map(p => p.id))
    onOffPage?.([...hiddenCameras])
    last = out
    room.setAttribute('data-layout', out.mode)
    setAttr(room, 'data-slot-shape', out.mode === 'gallery' ? shape : null)
    setAttr(room, 'data-slot-shape-pending', out.mode === 'gallery' && !uprightPhone && decided.pending ? decided.pending : null)
    const preview = out.floating === undefined ? undefined : out.people.get(out.floating)

    for (const person of everyone) {
      const slot = out.people.get(person.id)
      const box = person.box
      const cameraCount = person.cameras.length
      const decoded = decodedCameras.get(person.id)!
      const cameraGroup = cameraGroups.get(person.id)
      const group = slot && cameraGroup ? frameCameraGroup(slot, cameraGroup) : undefined
      const rect = group && preview && out.featured === person.id
        ? fitGroupClearOfPreview(group.rect, preview, width, height, prefs.corner)
        : group?.rect ?? slot
      const split = group?.axis ?? (slot ? splitAxis(slot, decoded) : 'columns')
      if (!rect) {
        setAttr(box, 'data-layout-hidden', '')
        place(box, { x: 0, y: 0, width: 0, height: 0 })
      } else {
        box.removeAttribute('data-layout-hidden')
        out.people.set(person.id, rect)
        if (!(dragging && out.floating === person.id)) place(box, rect)
      }
      // Which way one person's cameras split their tile: see call-layout.css.
      const tile = rect ?? { x: 0, y: 0, width: 0, height: 0 }
      const aspect = decoded[0]
      const fitted = rect && out.featured !== person.id && person.cameras.length === 1
      const maxCrop = out.mode !== 'solo' && aspect !== undefined && aspect < 1 ? MAX_PORTRAIT_GALLERY_CROP : undefined
      const picture = fitted ? pictureRect(tile, aspect, maxCrop) : undefined
      const portraitFrame = picture !== undefined && aspect !== undefined && aspect < 1 && picture.width < tile.width
      setAttr(box, 'data-portrait-frame', portraitFrame ? '' : null)
      if (picture) {
        setStyle(box, '--pic-x', `${picture.x - tile.x}px`)
        setStyle(box, '--pic-y', `${picture.y - tile.y}px`)
        setStyle(box, '--pic-w', `${picture.width}px`)
        setStyle(box, '--pic-h', `${picture.height}px`)
      } else {
        // A picture that is no longer fitted (it became the featured one, or
        // gained a second camera) fills its card again: drop the old frame,
        // or the name and the in-picture trace stay where it used to end.
        for (const name of PICTURE_FRAME) if (box.style.getPropertyValue(name)) box.style.removeProperty(name)
      }
      const count = Math.max(1, cameraCount)
      const splitAspect = tile.height > 0 ? tile.width / tile.height * (split === 'rows' ? count : 1 / count) : 0
      setAttr(box, 'data-split', split)
      const labelWidth = portraitFrame ? picture.width : rect?.width
      setAttr(box, 'data-narrow', labelWidth !== undefined && labelWidth < narrowLabelWidth ? '' : null)
      setAttr(box, 'data-floating', out.floating === person.id ? '' : null)
      setAttr(box, 'data-featured', out.featured === person.id ? '' : null)
      setAttr(box, 'data-initials', initialsOf(person.name))
      setAttr(box, 'data-camera', person.cameras.length > 0 ? 'on' : 'off')
      setStyle(box, '--camera-count', String(count))
      ensurePin(person, out)
      let offset = 0
      for (const [index, video] of person.cameras.entries()) {
        const sourceAspect = pictureAspect(video) ?? 0
        const portrait = sourceAspect > 0 && sourceAspect < 1
        // Keep a newly arriving portrait feed whole if the temporary equal
        // split would crop too much before every camera's aspect is known.
        const fillSplit = !group && cameraCount > 1 && portrait
          && Math.min(sourceAspect / splitAspect, splitAspect / sourceAspect) >= 1 - MAX_PORTRAIT_GALLERY_CROP
        setStyle(video, '--camera-index', String(index))
        const span = group?.spans[index]
        setStyle(video, '--camera-offset', span === undefined ? '' : `${offset * 100}%`)
        setStyle(video, '--camera-span', span === undefined ? '' : `${span * 100}%`)
        offset += span ?? 0
        setAttr(video, 'data-camera-index', String(index))
        setAttr(video, 'data-camera-orientation', portrait ? 'portrait' : null)
        setAttr(video, 'data-camera-fill', group || fillSplit ? '' : null)
        pageVideo(video, !rect || hiddenCameras.has(person.id))
        setAttr(video, 'data-picture', picture ? '' : null)
        const cropVertically = picture ? sourceAspect > 0 && sourceAspect < picture.width / picture.height
          : fillSplit && sourceAspect < splitAspect
        setAttr(video, 'data-crop', cropVertically ? 'vertical' : null)
      }
    }

    placeFeaturedName(out.floating === self?.id ? self?.box : undefined)

    // Each share's element, onto its place: positioned from its owner's
    // tile, because that is where it lives.
    for (const share of shares) {
      const slot = out.shares.get(share.id)
      pageVideo(share.video, !slot)
      const buttons = [...share.owner.box.querySelectorAll<HTMLElement>(':scope > .shareExpand')]
      const device = share.video.dataset.shareDevice
      const expand = device ? buttons.find(button => button.dataset.shareDevice === device)
        : buttons[share.owner.shares.indexOf(share.video)]
      if (expand) setAttr(expand, 'data-gallery-off-page', slot ? null : '')
      if (!slot) { unplaceVideo(share.video); continue }
      const origin = boxOrigin(share.owner.box)
      const picture = expand ? placeExpand(expand, slot, share.aspect, origin)
        : share.aspect ? fitRect(slot, share.aspect) : slot
      placeVideo(share.video, { x: picture.x - origin.x, y: picture.y - origin.y, width: picture.width, height: picture.height })
    }

    renderToolbar(everyone, shares.length, out)

    // A picture that was a share and is not any more keeps no pixels from
    // the stage: inline sizes outlive the share they were measured for.
    const current = new Set(shares.map(share => share.video))
    for (const video of styled) if (!current.has(video)) { unplaceVideo(video); styled.delete(video) }
    for (const video of current) styled.add(video)
  }

  /** Hands the room back to style.css. */
  function clear(everyone: Person[], keepPaging = false): void {
    room.removeAttribute('data-compact-stage')
    if (!keepPaging) {
      pager.root.hidden = true
      room.removeAttribute('data-gallery-paged')
      for (const person of everyone) {
        person.box.removeAttribute('data-gallery-off-page')
        for (const video of [...person.cameras, ...person.shares]) pageVideo(video, false)
      }
    }
    if (!room.hasAttribute('data-layout')) { bar.root.hidden = true; return }
    room.removeAttribute('data-layout')
    room.removeAttribute('data-slot-shape')
    room.removeAttribute('data-slot-shape-pending')
    room.style.removeProperty('--call-stage-top')
    bar.root.hidden = true
    last = undefined
    placeFeaturedName()
    for (const video of styled) unplaceVideo(video)
    styled.clear()
    for (const person of everyone) {
      for (const name of ['left', 'top', 'width', 'height', '--tile-w', '--tile-h', '--camera-count', '--pic-x', '--pic-y', '--pic-w', '--pic-h']) person.box.style.removeProperty(name)
      for (const attr of ['data-layout-hidden', 'data-floating', 'data-featured', 'data-initials', 'data-camera', 'data-split', 'data-narrow', 'data-portrait-frame']) person.box.removeAttribute(attr)
      for (const video of person.cameras) {
        video.style.removeProperty('--camera-index')
        video.style.removeProperty('--camera-offset')
        video.style.removeProperty('--camera-span')
        video.removeAttribute('data-camera-index')
        video.removeAttribute('data-camera-fill')
        video.removeAttribute('data-picture')
        video.removeAttribute('data-crop')
      }
      for (const expand of person.box.querySelectorAll<HTMLElement>(':scope > .shareExpand')) {
        expand.style.removeProperty('left'); expand.style.removeProperty('top'); expand.style.removeProperty('--share-label-width'); expand.removeAttribute('data-on-stage')
        expand.removeAttribute('data-gallery-off-page')
      }
      person.box.querySelector(`:scope > [${LAYOUT_ATTR}]`)?.remove()
    }
  }

  /** Pause only this gallery's video sinks. Tracks and call audio stay live,
   *  and another viewer of the same track keeps its independent sink. */
  function pageVideo(video: HTMLVideoElement, hidden: boolean): void {
    setAttr(video, 'data-gallery-off-page', hidden ? '' : null)
    if (hidden) { pausedVideos.add(video); video.pause() }
    else if (pausedVideos.delete(video) && video.isConnected && video.srcObject) void video.play().catch(() => {})
    for (const paused of pausedVideos) if (!paused.isConnected) pausedVideos.delete(paused)
  }

  function buildPager() {
    const root = document.createElement('div'); root.id = 'galleryPager'; root.className = 'galleryPager'; root.hidden = true
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', 'Gallery pages'); root.tabIndex = 0
    const label = document.createElement('span'); label.id = 'galleryPageStatus'; label.setAttribute('role', 'status')
    const speaking = document.createElement('span'); speaking.className = 'gallerySpeaking'
    const previous = document.createElement('button'); previous.type = 'button'; previous.textContent = '‹'; previous.setAttribute('aria-label', 'Previous gallery page')
    const next = document.createElement('button'); next.type = 'button'; next.textContent = '›'; next.setAttribute('aria-label', 'Next gallery page')
    const go = (page: number): void => { pages.go(page); apply() }
    previous.addEventListener('click', () => go(pages.page - 1))
    next.addEventListener('click', () => go(pages.page + 1))
    root.addEventListener('keydown', event => {
      const page = event.key === 'ArrowLeft' || event.key === 'PageUp' ? pages.page - 1
        : event.key === 'ArrowRight' || event.key === 'PageDown' ? pages.page + 1
        : event.key === 'Home' ? 0 : event.key === 'End' ? pages.pages - 1 : undefined
      if (page === undefined) return
      event.preventDefault(); go(page)
    })
    root.append(previous, label, next, speaking)
    return { root, label, previous, next, speaking }
  }

  function renderPager(gallery: boolean, talking: readonly Person[]): void {
    pager.root.hidden = !gallery || pages.pages <= 1
    if (pager.root.hidden) return
    setText(pager.label, `${pages.page + 1} of ${pages.pages}`)
    setAttr(pager.label, 'aria-label', `Gallery page ${pages.page + 1} of ${pages.pages}, ${pages.count} tiles`)
    setAttr(pager.root, 'data-page', String(pages.page + 1))
    const atStart = pages.page === 0
    const atEnd = pages.page === pages.pages - 1
    const focused = document.activeElement
    if ((atStart && focused === pager.previous) || (atEnd && focused === pager.next)) {
      pager.root.focus({ preventScroll: true })
    }
    pager.previous.disabled = atStart
    pager.next.disabled = atEnd
    const visible = new Set(pages.visible)
    const offPage = talking.filter(person => {
      const id = `p:${person.id}`
      return pages.has(id) && !visible.has(id)
    })
    const text = offPage.length ? `Speaking off page: ${offPage.map(person => person.name).join(', ')}` : ''
    setText(pager.speaking, text)
    setAttr(pager.speaking, 'title', text || null)
  }

  function boxOrigin(box: HTMLElement): { x: number; y: number } {
    return { x: parseFloat(box.style.left) || 0, y: parseFloat(box.style.top) || 0 }
  }

  function place(box: HTMLElement, rect: Rect): void {
    setStyle(box, 'left', `${rect.x}px`)
    setStyle(box, 'top', `${rect.y}px`)
    setStyle(box, 'width', `${rect.width}px`)
    setStyle(box, 'height', `${rect.height}px`)
    setStyle(box, '--tile-w', `${rect.width}px`)
    setStyle(box, '--tile-h', `${rect.height}px`)
  }

  function placeVideo(video: HTMLVideoElement, rect: Rect): void {
    setStyle(video, 'left', `${rect.x}px`)
    setStyle(video, 'top', `${rect.y}px`)
    setStyle(video, 'width', `${rect.width}px`)
    setStyle(video, 'height', `${rect.height}px`)
    setAttr(video, 'data-share-positioned', '')
  }

  /** Put the share action beside the picture or reserve a row for it. */
  function placeExpand(expand: HTMLElement, slot: Rect, aspect: number | undefined, origin: { x: number; y: number }): Rect {
    // Measure against the share slot. The camera thumbnail that owns the
    // button can be much narrower, especially for a portrait camera.
    setAttr(expand, 'data-on-stage', '')
    setStyle(expand, '--share-label-width', `${Math.max(0, slot.width - 16)}px`)
    const width = expand.offsetWidth || 180
    const height = expand.offsetHeight || 32
    let picture = aspect ? fitRect(slot, aspect) : slot
    const right = picture.x + picture.width
    let x: number, y: number
    if (slot.x + slot.width - right >= width + 8) {
      x = right + 8; y = picture.y
    } else if (picture.x - slot.x >= width + 8) {
      x = picture.x - width - 8; y = picture.y
    } else {
      if (picture.y - slot.y >= height + 8) {
        x = right - width; y = picture.y - height - 6
      } else {
        const inset = Math.min(height + 8, Math.floor(slot.height / 2))
        const available = { ...slot, y: slot.y + inset, height: slot.height - inset }
        picture = aspect ? fitRect(available, aspect) : available
        x = slot.x + slot.width - width - 8; y = slot.y
      }
    }
    setStyle(expand, 'left', `${x - origin.x}px`)
    setStyle(expand, 'top', `${y - origin.y}px`)
    return picture
  }

  function unplaceVideo(video: HTMLVideoElement): void {
    for (const name of ['left', 'top', 'width', 'height']) video.style.removeProperty(name)
    video.removeAttribute('data-share-positioned')
  }

  /** A way to spotlight somebody. Survives `render()` because main.ts keeps
   *  any child marked with `data-call-layout`. */
  function ensurePin(person: Person, out: LayoutResult): void {
    let pin = person.box.querySelector<HTMLButtonElement>(`:scope > button.tilePin[${LAYOUT_ATTR}]`)
    const wanted = !person.self && out.mode !== 'solo' && out.people.has(person.id)
    if (!wanted) { pin?.remove(); return }
    if (!pin) {
      pin = document.createElement('button')
      pin.type = 'button'
      pin.className = 'tilePin'
      pin.setAttribute(LAYOUT_ATTR, '')
      pin.addEventListener('click', () => {
        const id = pin!.closest<HTMLElement>('.participant')?.dataset.participant
        if (id === undefined) return
        pinned = pinned === id ? undefined : id
        // A pin is a request to see this person big: Speaker view is where
        // that happens. Unpinning leaves the view where it is.
        if (pinned !== undefined && view === 'gallery') view = 'speaker'
        apply()
      })
      person.box.append(pin)
    }
    const on = pinned === person.id
    setText(pin, on ? 'Unpin' : 'Pin')
    setAttr(pin, 'aria-pressed', String(on))
    setAttr(pin, 'aria-label', `${on ? 'Unpin' : 'Pin'} ${person.name}`)
  }

  // --- The control in the call bar ------------------------------------------

  function buildToolbar() {
    const root = document.createElement('div')
    root.id = 'callView'
    root.className = 'callView'
    root.hidden = true

    const views = document.createElement('div')
    views.className = 'callViewChoice'
    views.setAttribute('role', 'group')
    views.setAttribute('aria-label', 'Call layout')
    const buttons = new Map<CallView, HTMLButtonElement>()
    for (const [value, label] of [['gallery', 'Gallery'], ['speaker', 'Speaker'], ['share', 'Screen']] as const) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.dataset.view = value
      button.addEventListener('click', () => choose(value))
      buttons.set(value, button)
      views.append(button)
    }

    const speakingLine = document.createElement('p')
    speakingLine.id = 'speakingNow'
    speakingLine.className = 'speakingNow'

    const move = document.createElement('button')
    move.type = 'button'
    move.id = 'moveSelfView'
    move.className = 'quiet'
    move.hidden = true
    move.addEventListener('click', () => {
      prefs.corner = nextCorner(prefs.corner)
      savePref(storage, CORNER_KEY, prefs.corner)
      apply()
      move.setAttribute('aria-label', `Move my picture. Now ${prefs.corner.replace('-', ' ')}.`)
    })
    move.textContent = 'Move my picture'

    const options = document.createElement('details')
    options.className = 'callViewOptions'
    const summary = document.createElement('summary')
    summary.textContent = 'View options'
    options.append(summary)
    const panel = document.createElement('div')
    panel.className = 'callViewPanel'
    options.append(panel)
    const toggle = (key: string, label: string, get: () => boolean, set: (value: boolean) => void): HTMLInputElement => {
      const row = document.createElement('label')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = get()
      input.addEventListener('change', () => { set(input.checked); savePref(storage, key, input.checked); apply() })
      row.append(input, ` ${label}`)
      panel.append(row)
      return input
    }
    toggle(HIDE_SELF_KEY, 'Hide my own picture', () => prefs.hideSelf, value => { prefs.hideSelf = value })
    toggle(HIDE_NO_VIDEO_KEY, 'Hide people without video', () => prefs.hideNoVideo, value => { prefs.hideNoVideo = value })

    root.append(views, speakingLine, move, options)
    return { root, buttons, speakingLine, move }
  }

  function choose(value: CallView): void {
    view = value
    if (value !== 'share') {
      prefs.view = value
      savePref(storage, VIEW_KEY, value)
    }
    apply()
  }

  function renderToolbar(everyone: Person[], shareCount: number, out: LayoutResult): void {
    const current: CallView = out.mode === 'solo' ? view : out.mode
    for (const [value, button] of bar.buttons) {
      setAttr(button, 'aria-pressed', String(value === current))
      const disabled = value === 'share' && shareCount === 0
      if (button.disabled !== disabled) button.disabled = disabled
    }
    bar.move.hidden = out.mode !== 'solo'
  }

  function renderSpeaking(talking: readonly Person[]): void {
    // This device may be a companion with no incoming tracks, or its audio
    // analyser may be suspended. Lack of a detection does not prove silence.
    const text = talking.length ? `Speaking: ${talking.map(person => person.name).join(', ')}` : 'No other speakers detected'
    setText(bar.speakingLine, text)
    setAttr(bar.speakingLine, 'data-quiet', talking.length ? null : '')
  }

  // --- Dragging your own picture in a call of two ---------------------------

  function placeFeaturedName(preview?: HTMLElement): void {
    const main = last?.mode === 'solo' && last.featured !== undefined ? last.people.get(last.featured) : undefined
    // On desktop the featured picture can carry its own live trace along its
    // bottom (audio-activity.css), and then its name sits at the top.
    const nameOnTop = !!room.querySelector(':scope > .participant[data-featured] > .audioSignalInTile')
    let nameAtTop = false
    let nameWidth = ''
    let nameLeft = ''
    let traceWidth = ''
    let traceLeft = ''
    let traceLift = ''
    if (main && preview) {
      const left = parseFloat(preview.style.left)
      const top = parseFloat(preview.style.top)
      const right = left + parseFloat(preview.style.width)
      const bottom = top + parseFloat(preview.style.height)
      const spaceAbove = top - main.y
      const spaceBelow = main.y + main.height - bottom
      const clearance = FEATURED_NAME_CLEARANCE_EM * rootFontSize
      // Allow for the caption's inset and the preview's outline and ring.
      const spaceOnLeft = left - main.x - 12
      const across = right > main.x && left < main.x + main.width
      // The inset has its own bottom margin. Align both meters to its
      // picture, including any letterbox space. Leave the main meter at
      // the foot when the preview is above it or being dragged.
      if (nameOnTop && !dragging && spaceAbove > spaceBelow && spaceBelow >= 0 && spaceBelow < clearance
        && preview.querySelector(':scope > .audioSignalInTile')) {
        const y = parseFloat(preview.style.getPropertyValue('--pic-y')) || 0
        const h = parseFloat(preview.style.getPropertyValue('--pic-h')) || bottom - top
        traceLift = `${spaceBelow + Math.max(0, bottom - top - y - h)}px`
      }
      if (nameOnTop) {
        // The preview over the top edge: shorten the name to the space on its
        // left, or start it just past the preview's right edge.
        if (across && spaceBelow < main.height && spaceAbove < clearance && spaceBelow > spaceAbove) {
          if (spaceOnLeft >= NARROW_LABEL_EM * rootFontSize) nameWidth = `${spaceOnLeft}px`
          else {
            const start = right - main.x + 12
            nameLeft = `${start}px`
            nameWidth = `${Math.max(0, main.width - start - 8)}px`
          }
        } else if (across && spaceAbove < main.height && spaceBelow < clearance && spaceAbove > spaceBelow) {
          // The preview over the bottom edge, where the trace runs: end the
          // trace short of it, or start it just past the preview's right
          // edge, so the word saying who is speaking is never under it.
          const start = right - main.x + 12
          const spaceOnRight = main.width - start - 4
          if (Math.max(spaceOnLeft, spaceOnRight) < 6.5 * rootFontSize) {
            // A nearly full-width preview leaves no legible strip beside
            // it. Keep the other meter inside the picture, just above it.
            traceLift = `${main.height - spaceAbove + 6}px`
          } else if (spaceOnLeft >= spaceOnRight) {
            traceWidth = `${spaceOnLeft}px`
          } else {
            traceLeft = `${start}px`
            traceWidth = `${spaceOnRight}px`
          }
        }
      } else if (across && spaceAbove < main.height && spaceBelow < clearance && spaceAbove > spaceBelow) {
        nameAtTop = spaceOnLeft < NARROW_LABEL_EM * rootFontSize
        if (!nameAtTop) nameWidth = `${spaceOnLeft}px`
      }
    }
    setAttr(room, 'data-featured-name-top', nameAtTop ? '' : null)
    setStyle(room, '--featured-name-width', nameWidth)
    setStyle(room, '--featured-name-left', nameLeft)
    setStyle(room, '--featured-trace-width', traceWidth)
    setStyle(room, '--featured-trace-left', traceLeft)
    setStyle(room, '--featured-trace-lift', traceLift)
  }

  const onPointerDown = (event: PointerEvent): void => {
    const box = (event.target as Element | null)?.closest<HTMLElement>('.participant[data-floating]')
    if (!box || (event.target as Element).closest('button, a, input')) return
    if (event.button !== 0) return
    const start = { x: event.clientX, y: event.clientY, left: parseFloat(box.style.left) || 0, top: parseFloat(box.style.top) || 0 }
    dragging = true
    box.setPointerCapture(event.pointerId)
    box.setAttribute('data-dragging', '')
    const move = (e: PointerEvent): void => {
      const maxX = room.clientWidth - box.offsetWidth
      const maxY = room.scrollHeight - box.offsetHeight
      box.style.left = `${Math.max(0, Math.min(maxX, start.left + e.clientX - start.x))}px`
      box.style.top = `${Math.max(0, Math.min(maxY, start.top + e.clientY - start.y))}px`
      placeFeaturedName(box)
    }
    const up = (): void => {
      box.removeEventListener('pointermove', move)
      box.removeEventListener('pointerup', up)
      box.removeEventListener('pointercancel', up)
      box.removeAttribute('data-dragging')
      dragging = false
      if (last?.mode === 'solo') {
        const centreX = (parseFloat(box.style.left) || 0) + box.offsetWidth / 2
        const centreY = (parseFloat(box.style.top) || 0) + box.offsetHeight / 2
        prefs.corner = nearestCorner({ x: 0, y: 0, width: room.clientWidth, height: room.clientHeight }, centreX, centreY)
        savePref(storage, CORNER_KEY, prefs.corner)
      }
      apply()
    }
    box.addEventListener('pointermove', move)
    box.addEventListener('pointerup', up)
    box.addEventListener('pointercancel', up)
    event.preventDefault()
  }
  room.addEventListener('pointerdown', onPointerDown)
  let swipe: { id: number; x: number; y: number } | undefined
  const startSwipe = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch' || pager.root.hidden || (event.target as Element).closest('button, input, a, .screenPreview, [data-floating]')) return
    swipe = { id: event.pointerId, x: event.clientX, y: event.clientY }
    room.setPointerCapture(event.pointerId)
  }
  const finishSwipe = (event: PointerEvent): void => {
    if (!swipe || event.pointerId !== swipe.id) return
    const dx = event.clientX - swipe.x, dy = event.clientY - swipe.y
    swipe = undefined
    if (event.type === 'pointercancel' || Math.abs(dx) < 64 || Math.abs(dx) <= Math.abs(dy) * 1.5) return
    pages.go(pages.page + (dx < 0 ? 1 : -1)); apply()
  }
  room.addEventListener('pointerdown', startSwipe)
  room.addEventListener('pointerup', finishSwipe)
  room.addEventListener('pointercancel', finishSwipe)

  // --- What makes it run again ---------------------------------------------

  // Children and classes only: `render()` rebuilding a tile, a picture
  // arriving or leaving, a share starting, somebody starting to speak. Not
  // style, which is what this writes.
  const mutations = new MutationObserver(schedule)
  mutations.observe(room, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
  // ResizeObserver already runs before paint. Waiting for another animation
  // frame leaves the previous tile positions inside the newly clipped stage.
  const sizes = new ResizeObserver(() => apply())
  sizes.observe(room)
  media.addEventListener('change', schedule)
  compactStage.addEventListener('change', schedule)
  // A share may arrive before its first decoded dimensions, or change
  // shape while the same track stays live. Fit it when those dimensions
  // arrive rather than waiting for a scroll or an unrelated roster change.
  // These media events do not bubble; capture them from the stable room.
  const onVideoSize = (event: Event): void => {
    if (event.target instanceof HTMLVideoElement) schedule()
  }
  room.addEventListener('loadedmetadata', onVideoSize, true)
  room.addEventListener('resize', onVideoSize, true)
  // A strip longer than the room scrolls, and the stage follows the scroll
  // in the same frame so it never slides out of view.
  const onScroll = (): void => { if (room.hasAttribute('data-layout')) apply() }
  room.addEventListener('scroll', onScroll, { passive: true })
  room.addEventListener('focusout', schedule)
  schedule()

  return {
    setScope(next) {
      if (scope === next) return
      scope = next
      onOffPage?.([])
      pages.clear(); knownShares.clear(); pinned = undefined
      galleryShape = new GalleryShape(); shapeSignature = undefined; shownBefore = undefined
      speaker = new ActiveSpeaker(); stripOrder = new StripOrder(); view = prefs.view
      dockedView = false; beforeDock = undefined
    },
    refresh() {
      if (queued) cancelAnimationFrame(queued)
      queued = 0
      apply()
    },
    dispose() {
      mutations.disconnect()
      sizes.disconnect()
      media.removeEventListener('change', schedule)
      compactStage.removeEventListener('change', schedule)
      room.removeEventListener('loadedmetadata', onVideoSize, true)
      room.removeEventListener('resize', onVideoSize, true)
      room.removeEventListener('scroll', onScroll)
      room.removeEventListener('focusout', schedule)
      room.removeEventListener('pointerdown', onPointerDown)
      room.removeEventListener('pointerdown', startSwipe)
      room.removeEventListener('pointerup', finishSwipe)
      room.removeEventListener('pointercancel', finishSwipe)
      if (queued) cancelAnimationFrame(queued)
      if (recheck) clearTimeout(recheck)
      clear(people())
      bar.root.remove()
      pager.root.remove()
      pausedVideos.clear()
    },
  }
}

// Writes that do nothing when nothing changed, so a pass that changes
// nothing cannot wake anything up.
/** Where a fitted camera sits in its card; see call-layout.css and audio-activity.css. */
const PICTURE_FRAME = ['--pic-x', '--pic-y', '--pic-w', '--pic-h'] as const

function setStyle(el: HTMLElement, name: string, value: string): void {
  if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value)
}
function setAttr(el: Element, name: string, value: string | null): void {
  if (value === null) { if (el.hasAttribute(name)) el.removeAttribute(name); return }
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}
function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}
