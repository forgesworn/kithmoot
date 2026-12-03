# The room board during a call: 3 December 2026

Opening a room's own board while on a call in a wide window left the call
stage over the room. Its pictures covered the board and took its clicks, so
nothing on the board could be used until the call was left. Both the browser
build and the installed window did it.

While the board is open the call is no longer laid out call first. It is a
bounded strip under the board: the pictures, always as a gallery, over the
call controls. The audio chips fold away while there are pictures, since the
speaking rings already say who is talking; a voice call keeps them. Closing
the board gives the call its stage back. Phones are unchanged: they show the
board in their chat view.

Captures are from `test/board-during-call.spec.ts` at 1440 by 900 with three
synthetic people and Chromium's test camera.

| | Browser | Installed window |
| --- | --- | --- |
| Before | ![Before, browser](2026-12-03-board-during-call/before-browser.png) | ![Before, installed window](2026-12-03-board-during-call/before-desktop.png) |
| After | ![After, browser](2026-12-03-board-during-call/after-browser.png) | ![After, installed window](2026-12-03-board-during-call/after-desktop.png) |

The browser build's narrow pictures are the web camera's 9:16 picture in the
gallery's 16:9 slots, a separate gallery change.

## Checks

- `test/board-during-call.spec.ts`, chromium and chromium-desktop: on main it
  finds the call's pictures at 12 of 15 points over the board; with the fix
  the board takes a click and typing, every picture and the controls sit
  under it within a third of the window, and closing the board restores the
  call-first stage.
- `app/src/call-focus-model.test.ts`: the board turns call first off.
- call-focus, call-surface, boards, room-board, call-chat-divider, call-dock
  and desktop-room-layout specs in both Chromium projects: 88 passed, 4
  skipped. `desktop-room-layout.spec.ts:548` (a voice call's remote audio
  with the pane collapsed) fails on main's code on the same machine too.
