from hashlib import sha256
import json
from xml.etree import ElementTree as xml


TONES = (
    ('light', 'Light', ('#c28b72', '#efb99b', '#ffe3cb')),
    ('medium-light', 'Medium-light', ('#a86b4e', '#d79672', '#f6c5a2')),
    ('medium', 'Medium', ('#804b35', '#b5764d', '#e4a674')),
    ('medium-dark', 'Medium-dark', ('#5a3329', '#8b533a', '#c7835d')),
    ('dark', 'Dark', ('#352023', '#634037', '#a16a53')),
)
SVG = 'http://www.w3.org/2000/svg'
XLINK = 'http://www.w3.org/1999/xlink'
xml.register_namespace('', SVG)
xml.register_namespace('xlink', XLINK)

COMMON = {'gold', 'edge-color', 'top-shine', 'cheek', 'right-cheek'}
SPECIAL = {
    'thinking': {'thinking-hand-gold', 'thinking-hand-shine', 'm6', 'm8'},
    'angry': {'heat', 'volume-shine'},
    'hot-face': {'heat', 'volume-shine'},
    'furious': {'fury', 'volume-shine'},
    'mind-blown': {'base'},
    **{name: {'face', 'face-rim', 'head-shine', 'blush'}
       for name in ('tears-of-joy', 'rolling-laughter', 'love', 'pleading')},
}
# These expressions use a blue or green face as part of their meaning.
EXCLUDED = {'cold-face', 'nauseated'}


def channels(colour):
    colour = colour.lstrip('#')
    if len(colour) == 3:
        colour = ''.join(c * 2 for c in colour)
    return tuple(int(colour[i:i + 2], 16) for i in (0, 2, 4))


def blend(a, b, amount):
    return tuple(round(x + (y - x) * amount) for x, y in zip(a, b))


def skin_colour(colour, palette, role):
    source = channels(colour)
    r, g, b = source
    shadow, mid, light = map(channels, palette)
    luma = (r * .21 + g * .72 + b * .07) / 255
    if 'cheek' in role or role == 'blush':
        result = blend(shadow, (222, 98, 117), .62)
    elif 'shine' in role:
        result = blend(mid, light, .78)
    else:
        strength = max(0, min(1, (luma - .37) / .63))
        result = (blend(shadow, mid, strength * 2) if strength < .5
                  else blend(mid, light, strength * 2 - 1))
        if role in {'heat', 'fury'}:
            # Retain the hot/red expression, especially on the forehead.
            proximity = max(0, min(.8, (r - g) / 220))
            result = blend(result, (240, 58, 64), proximity)
    return '#' + ''.join(f'{channel:02x}' for channel in result)


def variant(master, slug, title, palette):
    root = xml.fromstring(master)
    root.set('role', 'img')
    root.set('aria-label', title)
    root.attrib.pop('aria-labelledby', None)
    old_title = root.find(f'{{{SVG}}}title')
    if old_title is not None:
        root.remove(old_title)
    root.insert(0, xml.Element(f'{{{SVG}}}title'))
    root[0].text = title
    changed = 0
    for gradient in root.iter():
        if gradient.tag not in {f'{{{SVG}}}linearGradient', f'{{{SVG}}}radialGradient'}:
            continue
        role = gradient.get('id', '').removeprefix('approved-')
        if role not in COMMON | SPECIAL.get(slug, set()):
            continue
        for stop in gradient:
            if (colour := stop.get('stop-color', '')).startswith('#'):
                stop.set('stop-color', skin_colour(colour, palette, role))
                changed += 1
    if not changed:
        raise ValueError(f'No skin paint found for {slug}')
    return xml.tostring(root, encoding='utf-8', short_empty_elements=True) + b'\n'


def generate_faces(source):
    manifest = json.loads((source / 'manifest.json').read_text())
    artwork = {entry['slug']: entry for entry in manifest['vectorArtwork'] if entry['tone'] == 0}
    entries = [(icon, artwork[icon['slug']]) for icon in manifest['definitions']
               if icon['category'] == 'Faces' and icon['slug'] not in EXCLUDED]
    for icon, art in entries:
        slug = icon['slug']
        if art['file'] != f'svg/{slug}.svg':
            raise ValueError(f'Unexpected source path for {slug}')
        master = (source / art['file']).read_bytes()
        if sha256(master).hexdigest() != art['sha256']:
            raise ValueError(f'ForgeMoji artwork differs from its manifest: {slug}')
        for index, (tone, label, palette) in enumerate(TONES, 1):
            variant_slug = f'{slug}-{tone}'
            title = f'{icon["title"]} ({label.lower()} skin tone)'
            yield ({
                'slug': variant_slug, 'label': title, 'keywords': ' '.join(icon['keywords']),
                'file': f'{variant_slug}.svg', 'shortcode': f':fs_face_{variant_slug.replace("-", "_")}:',
                'baseUnicode': icon['emoji'], 'tone': index, 'sourceSha256': art['sha256'],
            }, variant(master, slug, title, palette))
