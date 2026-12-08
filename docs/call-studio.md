# Call studio

## My microphone

In a call, open **My microphone** from your own tile, the microphone strip
or the **More** menu. Switch on **Noise gate** and raise the threshold while
you are quiet until the gate closes. Speak softly and check that it opens.
The line on the input meter marks the threshold. The device remembers the
setting. **Record a soundcheck** plays back a short
sample of your outgoing microphone, including its gate and voice effect.
The sample stays in memory and is discarded when you close the panel.

The gate reduces quiet sound between phrases. Background sound above the
threshold still passes while the gate is open. The outgoing track retains
its existing mute, voice masking and WebRTC noise-control settings.
On Android, open your own tile's name or your card in the microphone strip
to adjust the outgoing gate and see the microphone input level.

## Room mixer

Open **Mixer** beside the live microphone levels, or **More → Room mixer**.
Choose **Whole room** or one of
the microphone and screen-audio sources. The **Channels** list puts each
source's gain and mute beside the master. A person's mix mute silences their
channel in the room and programme. The caller controls whether their microphone
is live. Each source and the room mix have
gain, a gate, three-band EQ, compression and mute. The equaliser shows the
combined filter response on a logarithmic frequency scale. Drag a band point
up or down or use its labelled slider for one-decibel adjustments.
Call members see shared
changes and who made them. **Undo** restores the previous value for that
control.

Ordinary calls have one mix that every caller can edit. In **Run as a meeting**,
the room owner can assign the following moderation roles under **Room mixer**.

| Role | Access |
| --- | --- |
| Admin | Mix, programme recording, speaker controls and delegated role assignment |
| Moderator | Speaker controls and shared mix mutes |
| Host and Co-host | Mix and programme recording |
| Participant | View the mix and adjust their own microphone |

The owner signs role changes. Delegated speaker and role changes go through
the owner while their room is open. There are separate mixes for ordinary
and moderated mode. In a moderated call, publishing a new role roster
resets the shared controls so edits from the old permissions cannot be
replayed. The shared settings apply to updated web and desktop clients.
Each listener's headphone volume remains a device setting.

## Live audio rooms

On desktop and web, select **Live audio** under **Call mode** when creating a
room, or open **Moderation → Start live audio** in a call you own. People
join with their microphone off and see live microphone levels in place of
the gallery. **Show gallery** opens the pictures when you need them.

Listeners can raise a hand from the call surface. The room owner, Admins
and Moderators can open **Moderation** there to see raised hands and move
people between the audience and the stage. Hosts and Co-hosts can run the
mix and programme recording through **Mixer**.

Clients without the audio layout still enforce the room's speaker list.

## Programme

Select **Gallery**, **Speaker** or **Screen share** under **Programme scene**.
**Preview programme** shows a muted video preview on your device. For a
screen scene, choose whose shared screen to see.

**Record programme** opens the existing recording confirmation with the
shared scene selected, when available. The chosen layout and screen device
are fixed for that recording. Shared audio changes are applied as they
arrive. The programme targets 1280×720 at 30 fps, 3 Mbit/s video and
192 kbit/s audio, with a soft sample-peak ceiling on the mix. Actual quality
depends on the inputs and browser encoder. The existing in-memory capture
limit can end a programme recording sooner at these settings.

The existing signed recording warnings, late-join consent and local Save
and Share controls apply. Direct live output to external services is outside
this implementation.
