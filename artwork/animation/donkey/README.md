# Donkey acted animations

These editable 3D loops use the bundled orange **Donkey** character. The
reference is app/public/emoji/crypto-donkey.png.
The supplied transparent reference PNG has SHA-256
01d6743d4f962057d0e9d4e545c6d11eb54c824fd1570ec47c381c10f80f4df2.

The quadruped retains its orange coat, tall peach-inset ears, cream muzzle,
expressive amber eyes, tousled charcoal mane and tail tuft, and four dark hooves.
The geometry, materials, lighting, performance and coin are created locally by
build_donkey.py. No downloaded models, image planes, provider graphics or
external graphics requests are used.

The portrait loops use a tighter camera, larger eyes and a rounded muzzle.
Side-eye leads with the eyes, then turns one ear and lifts a brow. Belly Laugh
builds from a snort to a shoulder shake, smiling eyes and flopping ears.
Facepalm and Bitcoin use the full-body rig for the hoof gestures and coin toss.
The original Laugh keeps its picker entry and existing chat reference.
[Preview the portrait loops](review.html) in a browser.

On the Apple M4 Max with Blender 5.2.2, Cycles Metal and local FFmpeg:

~~~sh
/Applications/Blender.app/Contents/MacOS/Blender -b --python-exit-code 1 --python build_donkey.py -- /chosen/output sideeye preview
/Applications/Blender.app/Contents/MacOS/Blender -b /chosen/output/donkey-sideeye/donkey-sideeye.blend --python-exit-code 1 --python render_validate.py -- /chosen/output/donkey-sideeye
python3 encode_donkey.py /chosen/output/donkey-sideeye
~~~

Repeat with the variant `belly-laugh` and the output folder `donkey-belly-laugh`.
Both portraits use 72 transparent 512px RGBA PNG frames at 24 fps over three
seconds. The original full-body loops use 120 frames over five seconds. The
first unrendered frame matches frame 1. The render receipt records the Metal
device, animated controls, closure error, sample poses and distinct frame hashes.

Exports include a transparent, infinitely looping GIF below eight mebibytes,
a matching transparent PNG from the expressive hero pose for reduced motion and
stickers, a lossless alpha WebM, and an MP4 with a dark review background.
Export receipts record sizes, hashes and independently probed frame counts.

Generated scenes, frames, review files and receipts stay outside source control.
Only the reviewed GIF/PNG assets are copied into app/public/chat-art/; catalogue
metadata and native integration are owned by the integrating change.

After packaging, run `npm run artwork:generate` to create the
`donkey-*.animated.webp` derivatives with `gif2webp` and their stills with
`cwebp`. The committed profiles are lossless and never use lossy/mixed WebP or
FFmpeg's WebP encoder. `artwork/derivatives-v1.json` records exact tool
versions, options, source/output hashes and independent FFprobe qualification.

`npm run artwork:check` verifies each 512px animation’s expected frame count,
duration and infinite loop. It compares GIF timing with the WebP ANIM/ANMF
chunks without invoking image tools. Use the preview to check expressions at
picker size, edge quality on light and dark backgrounds, cadence and looping.
