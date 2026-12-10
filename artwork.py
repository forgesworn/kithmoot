from bisect import bisect_left
from math import cos, pi, sin

from designs import PALETTES


def n(value):
    return f'{value:.3f}'.rstrip('0').rstrip('.') if value else '0'


class Art:
    def __init__(self, slug):
        self.slug = slug
        self.defs = []

    def define(self, tag, name, attributes, content):
        key = f'{self.slug}-{name}'
        self.defs.append(f'<{tag} id="{key}" {attributes}>{content}</{tag}>')
        return f'url(#{key})'

    def gradient(self, name, stops, axis='x1="0" y1="0" x2="0" y2="1"'):
        content = ''.join(
            f'<stop offset="{offset}" stop-color="{colour}"'
            + (f' stop-opacity="{opacity[0]}"' if opacity else '') + '/>'
            for offset, colour, *opacity in stops
        )
        return self.define('linearGradient', name, axis, content)


def path(d, fill, attrs=''):
    return f'<path d="{d}" fill="{fill}"{(" " + attrs) if attrs else ""}/>'


def stroke(d, colour, width, attrs=''):
    return path(d, 'none', f'stroke="{colour}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round" {attrs}'.rstrip())


def circle(x, y, r, fill, attrs=''):
    return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{fill}"{(" " + attrs) if attrs else ""}/>'


def rect(x, y, w, h, fill, attrs=''):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{fill}"{(" " + attrs) if attrs else ""}/>'


def bands(palette, top, bottom):
    entries = [token.split(':') for token in PALETTES[palette].split()]
    weights = [int(entry[1]) if len(entry) == 2 else 1 for entry in entries]
    height = (bottom - top) / sum(weights)
    for (colour, *_), weight in zip(entries, weights):
        yield '#' + colour, top
        top += weight * height


# The same fabric displacement applies to every stripe, chevron and emblem.
# The cubic segments share tangents, so every shape bends with the cloth.
KNOTS = (13, 25, 38, 50, 60)
WAVE = (0, 2, 0, -3, -2)
TANGENTS = (.16, .01, -.28, -.10, .25)


def wave(x):
    i = min(len(KNOTS) - 2, max(0, bisect_left(KNOTS, x) - 1))
    span = KNOTS[i + 1] - KNOTS[i]
    t = (x - KNOTS[i]) / span
    a, b = WAVE[i:i + 2]
    m, p = (slope * span for slope in TANGENTS[i:i + 2])
    c = 3 * (b - a) - 2 * m - p
    d = 2 * (a - b) + m + p
    return a + t * (m + t * (c + t * d)), (m + t * (2 * c + t * 3 * d)) / span


def cloth_edge(start, end):
    x, y = start
    x2, y2 = end
    if x == x2:
        return f'L{n(x2)} {n(y2 + wave(x2)[0])}'
    slope = (y2 - y) / (x2 - x)
    knots = [k for k in KNOTS if min(x, x2) < k < max(x, x2)]
    if x > x2:
        knots.reverse()
    pieces = []
    for target in [*knots, x2]:
        offset, tilt = wave(x)
        end_offset, end_tilt = wave(target)
        third = (target - x) / 3
        target_y = y + slope * (target - x)
        points = (x + third, y + offset + third * (tilt + slope),
                  target - third, target_y + end_offset - third * (end_tilt + slope),
                  target, target_y + end_offset)
        pieces.append('C' + ' '.join(map(n, points)))
        x, y = target, target_y
    return ''.join(pieces)


def cloth(points, close=True):
    x, y = points[0]
    segments = list(zip(points, points[1:]))
    if close:
        segments.append((points[-1], points[0]))
    return f'M{n(x)} {n(y + wave(x)[0])}' + ''.join(cloth_edge(a, b) for a, b in segments) + ('Z' if close else '')


def warped_ring(x, y, r):
    points = [(x + r * cos(i * pi / 16), y + r * sin(i * pi / 16)) for i in range(32)]
    return 'M' + 'L'.join(f'{n(px)} {n(py + wave(px)[0])}' for px, py in points) + 'Z'


def flag(art, palette, kind):
    top, bottom = 12, 46
    outline = cloth([(13, top), (59, top), (59, bottom), (13, bottom)])
    clip = art.define('clipPath', 'fabric', '', path(outline, '#fff'))
    fold = art.gradient('fold', [
        ('0', '#241b39', '.22'), ('.19', '#fff', '.16'), ('.35', '#fff', '.07'),
        ('.57', '#241b39', '.20'), ('.76', '#241b39', '0'),
        ('.90', '#fff', '.14'), ('1', '#241b39', '.11'),
    ], 'x1="0" x2="1" y1="0" y2="0"')
    metal = art.gradient('metal', [
        ('0', '#463958'), ('.23', '#827391'), ('.48', '#efdcf4'),
        ('.7', '#b5a4c1'), ('1', '#655570'),
    ], 'x1="0" x2="1" y1="0" y2="0"')
    finial = art.gradient('finial', [('0', '#fff1fc'), ('.5', '#ae9ab7'), ('1', '#614e71')])
    layers = []
    for colour, y in bands(palette, top, bottom):
        layers.append(path(cloth([(13, y), (59, y), (59, bottom), (13, bottom)]), colour))
    if kind in ('progress', 'inclusive'):
        colours = ('#17141b', '#744331', '#5bcffa', '#f5abb9', '#fff')
        for i, colour in enumerate(colours):
            point = 36 - i * 3.9
            # Let the chevron layers extend beyond the clip at the hoist.
            inset = 36 - point
            layers.append(path(cloth([(13, top - 12 + inset), (point, 29),
                                      (13, bottom + 12 - inset)]), colour))
        if kind == 'inclusive':
            layers.append(path(cloth([(13, 20), (22.3, 29), (13, 38)]), '#ffd800'))
            layers.append(stroke(warped_ring(16.8, 29, 2), '#7902aa', '1.15'))
    if kind == 'intersex':
        layers.append(stroke(warped_ring(36, 29, 8.25), '#7902aa', '2.45'))
    if kind == 'demi':
        layers.append(path(cloth([(13, top), (30.5, 29), (13, bottom)]), '#17141b'))
    return (rect(8, 7, 5.6, 51, metal, 'rx="2.8" stroke="#41334f" stroke-width=".8"')
            + f'<g clip-path="{clip}">' + ''.join(layers) + path(outline, fold)
            + stroke(cloth([(14, top + 1.1), (58, top + 1.1)], False), '#fff', '.65', 'opacity=".38"')
            + '</g>' + stroke(outline, '#392e49', '1.25', 'opacity=".55"')
            + circle(10.8, 7.4, 4.1, finial, 'stroke="#52415f" stroke-width=".75"')
            + circle(9.75, 6.15, .85, '#fff7ff', 'opacity=".8"'))


HEART = 'M32 55C27.5 52 5 38.5 5 23.7C5 14.6 11.1 8.8 19.3 8.8C24.7 8.8 29.2 11.4 32 15.4C34.8 11.4 39.3 8.8 44.7 8.8C52.9 8.8 59 14.6 59 23.7C59 38.5 36.5 52 32 55Z'


def heart_motif(kind):
    if kind in ('progress', 'inclusive'):
        layers = ''.join(
            path(f'M0 -7L{41 - i * 4.5:g} 31L0 69Z', colour)
            for i, colour in enumerate(('#17141b', '#744331', '#5bcffa', '#f5abb9', '#fff'))
        )
        if kind == 'inclusive':
            layers += path('M0 -7L19 31L0 69Z', '#ffd800')
            layers += circle(12.2, 31, 2.55, 'none', 'stroke="#7902aa" stroke-width="1.65"')
        return layers
    if kind == 'intersex':
        return circle(32, 30, 10.75, 'none', 'stroke="#7902aa" stroke-width="3.5"')
    if kind == 'demi':
        return path('M4 8.7L30.5 31.85L4 55Z', '#17141b')
    return ''


def heart(art, palette, motif=''):
    clip = art.define('clipPath', 'heart', '', path(HEART, '#fff'))
    shine = art.gradient('enamel', [('0', '#fff', '.46'), ('.36', '#fff', '0'),
                                    ('.58', '#39254b', '0'), ('1', '#281639', '.42')])
    stripes = ''.join(rect(4, n(y), 56, n(56 - y), colour) for colour, y in bands(palette, 8.7, 55))
    return (f'<g clip-path="{clip}">' + stripes + heart_motif(motif) + path(HEART, shine) + '</g>'
            + stroke(HEART, '#352344', '1.4', 'opacity=".58"')
            + stroke('M10.5 22.5C11 16.7 15 13.3 20 13.2', '#fff', '2.1', 'opacity=".43"')
            + stroke('M24 14C25 14.3 26 14.9 26.7 15.5', '#fff', '1.8', 'opacity=".26"'))


def double_heart(art):
    pink = art.gradient('pink', [('0', '#ffb4c9'), ('.43', '#f65c91'), ('1', '#b51c60')])
    purple = art.gradient('purple', [('0', '#e9c6ff'), ('.46', '#ad6ce7'), ('1', '#672ea1')])
    return (path(HEART, purple, 'transform="translate(1 10) rotate(-17 32 32) scale(.67)" stroke="#542b74" stroke-width="1.8"')
            + path(HEART, pink, 'transform="translate(20 15) rotate(12 32 32) scale(.68)" stroke="#972252" stroke-width="1.8"')
            + stroke('M9 24c.8-3.3 2.8-5 5.5-5.6M30 28c1-3.3 3.3-5.1 6-5.1', '#fff', '1.7', 'opacity=".47"')
            + path('M48 4c1 5 3 7 8 8-5 1-7 3-8 8-1-5-3-7-8-8 5-1 7-3 8-8Z', '#f3b744', 'stroke="#96612b" stroke-width=".8"')
            + circle(57, 5.5, 2, '#fbda82'))


def rainbow(art):
    cloud_paint = art.gradient('cloud', [('0', '#fff'), ('.56', '#e9effc'), ('1', '#b3b8e3')])
    gloss = art.gradient('arc-light', [('0', '#fff', '.32'), ('.40', '#fff', '0'), ('1', '#302447', '.27')])
    arcs = []
    for i, (colour, _) in enumerate(bands('rainbow', 0, 6)):
        radius = 24.5 - 3 * i
        arcs.append(path(f'M{n(32-radius)} 43v-4a{radius} {radius} 0 0 1 {radius*2} 0v4', 'none', f'stroke="{colour}" stroke-width="3.05"'))
    # Trace the combined outer and inner edges for an even gloss layer.
    arch = 'M6 43v-4a26 26 0 0 1 52 0v4H40v-4a8 8 0 0 0-16 0v4Z'
    clouds = ('M8.5 52.2a5.7 5.7 0 0 1-.2-11.3 7.3 7.3 0 0 1 13.3 2.5'
              ' 4.6 4.6 0 0 1-.8 8.8ZM44 52.2a5 5 0 0 1-.8-9.9 7.1 7.1 0 0 1 13.2-.7'
              ' 5.4 5.4 0 0 1-.6 10.6Z')
    return (stroke(arch, '#37264a', '1.15', 'opacity=".54"') + ''.join(arcs) + path(arch, gloss)
            + path(clouds, cloud_paint, 'stroke="#77749a" stroke-width="1" stroke-linejoin="round"')
            + stroke('M10 44q2-3.3 4.9-2.5m30.6 2q2.4-3.8 5.5-2.9', '#fff', '1.35', 'opacity=".82"'))


def trans_symbol(art):
    metal = art.gradient('symbol', [('0', '#5bcffa'), ('.36', '#bea4f2'), ('.69', '#f7adc8'), ('1', '#ac51a3')])
    symbol = 'M44 29a12 12 0 1 1-24 0 12 12 0 1 1 24 0ZM32 41v16m-7-8h14m2-29L54 7m-9 0h9v9M23.5 20.5 9 6m0 7V6h7M12.5 20.5l11-11'
    return stroke(symbol, '#513968', '7.2') + stroke(symbol, metal, '5.2') + stroke('M24 24a9.2 9.2 0 0 1 9-4', '#fff', '1.2', 'opacity=".62"')


LOOP = 'M32 32C25.8 23.3 21.3 19.3 15.7 19.3C8.7 19.3 4.9 25.6 4.9 32C4.9 38.4 8.7 44.7 15.7 44.7C21.3 44.7 25.8 40.7 32 32C38.2 23.3 42.7 19.3 48.3 19.3C55.3 19.3 59.1 25.6 59.1 32C59.1 38.4 55.3 44.7 48.3 44.7C42.7 44.7 38.2 40.7 32 32Z'


def infinity(art, gold):
    if gold:
        ribbon = art.gradient('ribbon', [('0', '#fff2a8'), ('.33', '#f9d05e'), ('.61', '#d6931f'), ('1', '#ac6714')])
    else:
        ribbon = art.gradient('ribbon', [('0', '#e74365'), ('.18', '#f58138'), ('.34', '#f2ca49'),
                                        ('.48', '#4cbd80'), ('.66', '#23a0cf'), ('.83', '#7569e4'), ('1', '#ba54ca')],
                              'x1="0" x2="1" y1="0" y2=".19"')
    over = 'M25.2 40.4C27.2 38.1 29.6 35.4 32 32C34.3 28.8 36.4 26.2 38.9 23.9'
    dark = '#6c451f' if gold else '#3e2d59'
    crossing = stroke(over, dark, '9.4')
    if gold:
        crossing += stroke(over, '#e9ac37', '7.0')
    else:
        mid = art.gradient('crossing', [('0', '#deb459'), ('.45', '#65c378'), ('1', '#3eb7ad')],
                           'x1="0" x2="1" y1="1" y2="0"')
        crossing += stroke(over, mid, '7.0')
    return (stroke(LOOP, dark, '9.4') + stroke(LOOP, ribbon, '7.0') + crossing
            + stroke('M7.7 29C9 24.4 11.5 22.2 15.5 22.2M43.8 22.6c3-1.8 6.6-1.8 9.1.2', '#fff', '1.3', 'opacity=".48"'))


def butterfly(art):
    top = art.gradient('upper', [('0', '#ffe098'), ('.48', '#fcaa59'), ('1', '#df6178')])
    bottom = art.gradient('lower', [('0', '#e394df'), ('.48', '#b06cce'), ('1', '#714aa2')])
    upper = 'M31 34C24 13 14 6 6 9C1 11 4 23 10 30C16 37 24 39 31 34Z'
    lower = 'M31 34C25 31 17 33 12 38C5 45 9 55 16 55C24 55 29 46 31 34Z'
    wing = path(lower, bottom, 'stroke="#683668" stroke-width="1.25"') + path(upper, top, 'stroke="#794053" stroke-width="1.25"')
    details = (stroke('M9 13c8-.7 15.5 8.6 18.3 17.3M12.5 47c1.8-5.7 6.7-9.8 12.2-9.9', '#fff1cf', '1.5', 'opacity=".65"')
               + circle(13.5, 19.3, 2.35, '#fff7e1', 'opacity=".8"') + circle(18.4, 24.9, 1.25, '#fff7e1', 'opacity=".77"')
               + circle(16, 46.8, 2.05, '#ffd8ef', 'opacity=".68"'))
    return (wing + f'<g transform="translate(64 0) scale(-1 1)">{wing}</g>'
            + details + f'<g transform="translate(64 0) scale(-1 1)" opacity=".8">{details}</g>'
            + stroke('M31 28C29 22 26 20 23 19m10 9c2-6 5-8 8-9', '#593653', '1.8')
            + path('M32 25c3 0 3.9 2.6 3.9 7.2 0 5-1.7 12.3-3.9 16.8-2.2-4.5-3.9-11.8-3.9-16.8 0-4.6.9-7.2 3.9-7.2Z', '#634059')
            + stroke('M31 29c-.9 3-.7 6.7.3 9.5', '#f0ad9e', '1.25', 'opacity=".7"'))


def text_bubble(art):
    body = art.gradient('bubble', [('0', '#c6faf3'), ('.53', '#89dad7'), ('1', '#459cae')])
    return (path('M15 9h34c7 0 11 5 11 11v18c0 7-4 11-11 11H30L16 56v-7h-1C8 49 4 45 4 38V20C4 14 8 9 15 9Z',
                 body, 'stroke="#2f5969" stroke-width="1.5" stroke-linejoin="round"')
            + stroke('M10 20c0-3.6 2.8-6.2 6.5-6.2H40', '#fff', '1.5', 'opacity=".55"')
            + stroke('M15 23h33M15 30h33M15 37h22', '#28576a', '3.5'))


def headphones(art):
    band = art.gradient('band', [('0', '#bcaffb'), ('.53', '#8d79d7'), ('1', '#52468d')])
    cup = art.gradient('cup', [('0', '#e1d5fb'), ('.44', '#b6a4ee'), ('1', '#7b66c5')])
    arc = 'M10 40V28a22 22 0 0 1 44 0v12'
    return (stroke(arc, '#3e365f', '9') + stroke(arc, band, '6.3')
            + stroke('M12 27c1-10 8.8-17.5 18-18.5', '#fff', '1.3', 'opacity=".54"')
            + rect(5, 32, 13, 18, cup, 'rx="6" stroke="#473967" stroke-width="1.25"')
            + rect(46, 32, 13, 18, cup, 'rx="6" stroke="#473967" stroke-width="1.25"')
            + rect(14, 30, 8, 23, '#53467b', 'rx="3.5"')
            + rect(42, 30, 8, 23, '#53467b', 'rx="3.5"')
            + stroke('M16.6 35.5v10.8M44.6 35.5v10.8', '#8a79bd', '1.05'))


def availability(art, held):
    top, base, edge = ('#ffe098', '#eaa743', '#825018') if held else ('#fc9a9b', '#d64258', '#88283d')
    enamel = art.gradient('status', [('0', top), ('.68', base), ('1', edge)])
    mark = ('M25 24v16m14-16v16', '#573512', '5.5') if held else ('M21.5 32h21', '#fff1eb', '5.6')
    return (circle(32, 32, 24, enamel, f'stroke="{edge}" stroke-width="1.65"')
            + stroke('M13 28c2.2-8.5 8.5-14.5 15.7-16', '#fff', '1.75', 'opacity=".49"')
            + stroke(*mark))


def draw(art, icon):
    match icon.design:
        case 'flag' | 'progress' | 'inclusive' | 'intersex' | 'demi':
            return flag(art, icon.palette, icon.design)
        case 'heart':
            return heart(art, icon.palette, icon.motif)
        case 'double-heart':
            return double_heart(art)
        case 'rainbow':
            return rainbow(art)
        case 'trans-symbol':
            return trans_symbol(art)
        case 'infinity' | 'gold-infinity':
            return infinity(art, icon.design == 'gold-infinity')
        case 'butterfly':
            return butterfly(art)
        case 'text':
            return text_bubble(art)
        case 'headphones':
            return headphones(art)
        case 'hold' | 'busy':
            return availability(art, icon.design == 'hold')
        case _:
            raise ValueError(f'Unknown design {icon.design}')
