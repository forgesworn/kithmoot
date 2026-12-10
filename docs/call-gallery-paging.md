# Manual call gallery pages

The full call stage measures how many readable cards fit, up to nine per page.
The gallery uses 3:2 reference cards for a landscape mix, 3:4 for a portrait
mix, and square when at least one third of cameras face each way. Upright phone
layouts use the portrait reference. These shapes set the row height and page
capacity. Each portrait camera can take a narrower card in its row, keeping the
gap between visible cards even and preserving at least three quarters of the
image height. A new camera mix waits eight seconds to change the reference
shape unless the stage is already reflowing or settling after admission.

In a single-page gallery, mixed camera shapes and extra-tall upright feeds can
use cards sized to their live pictures. Camera-off members follow the gallery's
shape. On wider pages, an extra-tall camera can keep its full frame when its
card stays readable at the shared row height.

The last partial page uses the same row height as the full page. Camera-off
members keep a named card. Screens have their own card in Gallery and take
the stage in Screen view.

Previous/next controls show the page and total tile count. Keyboard navigation
supports arrows, Page Up/Down and Home/End within the page control. A horizontal
touch swipe across a camera/card changes the page; buttons, screen drawing and
the draggable self-view retain their own gestures. Controls are at least 44px.

A call owns its page, stable participant/share order and pin. Roster reorder and
new arrivals do not reorder existing members. A resize or departure retains a
surviving tile from the selected page. Another call starts with fresh selection.
Page one gives priority to pinned and recently sustained speakers. A control
keeps its tile on the page while focused. The gallery pager names speakers
outside the selected page and retains keyboard focus at the first and last
pages, where one of the direction buttons becomes unavailable.

Off-page gallery video elements pause. Their received tracks, audio and separate
share-viewer video sinks continue. Returning resumes the original gallery video;
video recovery must not diagnose the deliberately paused clock as a frozen
picture. This limits unnecessary gallery playback, but makes no measured battery
or network-saving claim.

Validation covers the pure ordering/layout model and real browser audio/video
on desktop and a touch-sized phone. Two real synthetic-media participants plus
24 layout stand-ins exercise paging: audio energy and popout playback advance,
the hidden gallery camera pauses, and returning retains its original element
and track. Existing call docking, layouts, viewer and annotation checks pass.
Stand-ins do not qualify a 26-person encoded-media call.

This implements the gallery paging portion of G12 and the off-page playback
portion of G10. Physical battery measurements, room-capacity qualification,
speaker-view scale and native Android parity remain open. The browser
[persistent call surface](call-surface.md) keeps the gallery visible across
conversation navigation; G14 still requires physical and native acceptance.
