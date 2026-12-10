# KithMoot Emoji Library

Four standalone collections of transparent SVG artwork. Open [the offline gallery](index.html) to search by name or meaning and compare 24–256 px previews on light and dark backgrounds.

| Collection | Artwork |
| --- | --- |
| [LGBTQ+ Pride](pride/manifest.json) | 23 flags, a matching enamel heart for each flag, Pride rainbow, transgender symbol and Love is love |
| [Neurodiversity](neurodiversity/manifest.json) | 51 icons for identity, everyday expression and access requests, including the infinity symbols, ADHD butterfly, 30 Room Signals and 16 signals for sensory needs, communication and task support |
| [Availability](availability/manifest.json) | On Hold and Busy |
| [Face skin tones](face-tones/manifest.json) | Five skin tones for each of 46 ForgeMoji faces. The original yellow forms remain in ForgeMoji. Cold and nauseated retain their expression colours. |

Each folder contains a manifest and individual files in `svg/`. Use the human-readable label as the icon’s accessible name. Entries with a Unicode value retain that value in chat. The remaining chat emoji have explicit shortcodes. Coloured face variants use shortcodes because the underlying Unicode smileys have no standard skin-tone sequences. Availability entries have status identifiers.

The delivered SVGs work without dependencies. To rebuild, run `PYTHONDONTWRITEBYTECODE=1 python3 build.py` with ForgeMoji v0.2.2 in a sibling folder, or pass its location using `--forgemoji`. Add `--check` to compare the generated SVGs and manifests with the working tree. Each manifest includes SHA-256 digests for bundling.

[MIT licence](LICENSE) · [Artwork credits](CREDITS.md)
