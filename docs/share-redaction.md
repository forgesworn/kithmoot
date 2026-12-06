# Redaction boxes and hidden shares

Redaction boxes let a person cover parts of their screen in a desktop share,
and Hide my share covers all of it. The rule they serve: pixels inside an
active box, and every pixel of a hidden share, are never encoded or sent.
Whenever KithMoot cannot be sure where a box falls in the outgoing picture,
it covers the whole picture, never the raw frame.

## What a cover looks like

A pattern, not plain black, which reads as a fault (`app/src/share-cover.ts`).
It is drawn in code, so there is nothing to load and nothing that can fail to
arrive; if a pattern cannot be made the cover is a solid colour, never
nothing. It is never made from the captured picture (no blur, no
pixelation), so nothing of what it covers can be worked back out of it. The
same cover is used for a box, for a hidden share, and for every case below
where the page is not sure.

## Hiding a share on purpose

While a share is on, Hide my share in the call controls covers the whole
outgoing picture until Show my share is pressed. It uses the canvas every
desktop share already goes through:

- The plan for a hidden share covers everything, and a plan that covers
  everything never draws the raw frame. Hiding is painted at once, not at the
  next tick, and so is showing.
- The track is never swapped or stopped, so nothing is renegotiated and the
  far end sees no gap, only the cover.
- The share's sound is silenced while hidden and comes back when shown.
- A share that ends while hidden does not leave the next one hidden.
- It works for a whole screen, a window and an area. It is offered where the
  canvas is: the desktop app on macOS, Windows and Linux X11. Not on Wayland,
  and not in a browser.

## Stage 1 (desktop app: whole screen and area)

A box is a frameless, transparent, always-on-top window on the real screen
(`desktop/redaction.mjs`). The sharer sees through it, and clicks inside it
pass through to whatever is beneath. On macOS and Windows the main process
watches the real cursor to decide when, because forwarded mouse moves are
unreliable. On Linux (X11) the window is given a shape instead, its bar,
edge and grips and nothing else, so the X server itself sends a click in the
middle to whatever is beneath: Electron's reading of the cursor there stops
moving once the pointer is over another program's window, which is where a
box usually sits, so a watched box went click-through and stayed so
(`docs/decisions.md`, 28 September 2026). The bar across the top moves it, the corners resize it (both follow
`screen.getCursorScreenPoint()` in the main process, not a CSS drag region),
and arrow keys nudge it. Each box can be turned off ("Shown") and on
("Hidden from share"), and the call controls turn every box on or off at
once. Boxes can be added before or during a share and close when the call
ends. `setContentProtection(true)` keeps a box out of the capture where the
OS honours it; nothing relies on that.

The path from capture to publish:

1. Before asking for a picture the page calls `redactionBegin`, and the main
   process forgets the last source. It also turns Chromium's system picker
   off while any box exists, because that picker never says what was chosen.
2. The display handler in `desktop/main.mjs` records the source it answers
   with: a screen and its display id (`captureOf` in
   `desktop/redaction-geometry.mjs`), a window, or, for an area share, the
   monitor under the frame. While a box is on, the chooser offers screens only.
3. The main process reports every box's real window bounds and every
   display's bounds, in DIP, with the recorded source, and reports again
   whenever a box moves, resizes, toggles or closes, or a display changes.
4. In the page, a whole-screen share never publishes the raw track:
   `DesktopRedaction#redact` (`app/src/redaction.ts`) draws it into a canvas
   and only the canvas track reaches the call, boxes or not, so a box can
   appear mid-share without a track swap. An area share already crops through
   a canvas (`app/src/share-area.ts`) and redacts in the same step.
5. Each frame is planned before anything is drawn (`planRedaction` and
   `cropPlan` in `app/src/redaction-geometry.ts`): box bounds are mapped from
   DIP to frame pixels by frame size over display size, padded by 3 DIP and
   rounded outwards. A box on another display does not intersect. While a box
   moves, the hull of its old and new places stays covered for 400 ms, and a
   box turned off or closed keeps its last place covered as long.
6. The plan covers everything, and the raw frame is never drawn, when the source is
   unknown, when it is a window, when the track's own `displaySurface`
   disagrees with the main process, when the display is gone, or when the
   picture's shape differs from the display's by more than 2%. It also covers
   everything for 1 s after any display is added, removed or rescaled, while the
   OS may still be moving and rescaling windows; the main process reads the
   state again at 250 ms and just after 1 s in case no window event follows.
   And it covers everything while any held box touches two displays whose scale
   factors differ (or are not reported): Windows converts a straddling
   window's bounds by the display holding most of it, so the other part
   would be misplaced.
7. The main process keeps every box on one display: a move slides it back
   onto whichever display holds most of it, and a resize stops at the edge of
   the display it started on.

Known rough edge: a share started through the macOS 15 system picker before
any box existed has no recorded source, so it is wholly covered (and stays so)
once a box is turned on. That is the fail-closed answer; stopping and sharing
again with a box present uses KithMoot's own chooser and works normally.

A plain window share is refused while any screen box is on. A plain window
share started with every box off is wholly covered when a screen box is turned on.

For masks inside a window, use **More → Share a window with redaction** on
desktop. Choose another app's window, add and position as many regions as
needed, then start sharing. The large preview is local. The small preview
shows what others receive. Edits made during sharing cover the outgoing
picture until **Show my share** is pressed. After a source size change,
check the regions and confirm the new picture. Masks cover fixed parts of
the picture, so move a mask if the content moves. This mode shares no sound.
KithMoot windows and sources that the OS cannot identify as windows are
excluded from this chooser.

Boxes are not offered on Wayland, where an app cannot place its own window or
read screen coordinates; the preview area share is the way to keep things
private there. Browsers get no boxes and behave as before.

`desktop/test/redaction.spec.ts` reads the pixels of the published RTP sender
track, and of the picture the far end decodes, to check the boxed region is
covered and the rest is not, for a screen share and an area share, and that a
hidden share is covered everywhere, here and at the far end, on one track.

## Design note: mapping screen boxes to single-app shares

Electron's `desktopCapturer` names a window but never says where it is, so a
screen box cannot be mapped into a single app's picture. The
window-redaction preview positions its masks relative to the captured
picture, so it does not depend on screen coordinates. Mapping the separate
screen boxes onto a window would need a locator per OS:

- **macOS:** `CGWindowListCopyWindowInfo` through JXA (`osascript -l
  JavaScript` with the ObjC bridge), matching the source's `CGWindowID` (the
  number in `window:<id>:0`) and reading `kCGWindowBounds`. Polled, or kept as
  one long-lived `osascript` process reading requests on stdin to avoid a
  spawn per frame. Needs no extra permission beyond Screen Recording.
- **Windows:** the source id carries the `HWND`. A long-lived PowerShell
  process with a small `Add-Type` P/Invoke of `GetWindowRect`,
  `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` (the captured frame
  excludes the invisible resize border) and `IsIconic`, answering requests
  over stdin and stdout.
- **X11:** the source id carries the X window id. A small in-house helper
  asks the X server for `_NET_FRAME_EXTENTS` and translates the window's
  geometry to root coordinates (`XGetGeometry`, `XTranslateCoordinates`),
  rather than depending on an external tool such as `xwininfo`. Wayland stays
  out of scope for the same reason as stage 1.

The same fail-closed rules apply: the window's bounds must be fresh (a
timestamped answer no older than a few frames), the picture's shape must match
the window's, and the window must be on one display with a known scale; a
minimised, off-screen, mid-resize or unanswered window sends
the cover while any box is on. Box geometry would then map by window origin
rather than display origin, reusing `planRedaction` with the window standing
in for the display. Occluding windows are the sharer's own concern: the
capture of a single app does not include what is on top of it.

## Switching desktops (1 October 2026)

Boxes are windows on every macOS desktop, fixed where they were put. Switching
desktops slides everything beneath them sideways, and for a second or two the
text that ends up under a box was readable on its way there. Nothing from the
system says so in time: `NSWorkspaceActiveSpaceDidChangeNotification` comes when
the slide is over.

So the picture is checked first. Every outgoing frame, whole-screen or area, is
sampled at 48×27 cells and compared with the one before it before any of it is
drawn (`FrameJump` in `app/src/redaction-geometry.ts`, `watchForJumps` in
`app/src/redaction.ts`). When at least 40% of cells changed, with a box on, the
whole share is covered (reason `moving`) and stays covered until the picture has
been still for 1.5 seconds. A frame that cannot be sampled counts as a jump. The
desktop's Space-change notification also starts the existing display settle
(`desktop/redaction.mjs`), so the cover holds while the system finishes.

A full-screen scroll or video beneath a box costs a moment's cover too: the cover
goes on, never off, when in doubt.
