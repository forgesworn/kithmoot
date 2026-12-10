#!/usr/bin/env python3
import argparse
from hashlib import sha256
from html import escape
from itertools import chain
import json
from pathlib import Path
from xml.etree import ElementTree as xml

from access_artwork import DRAWINGS as ACCESS_DRAWINGS
from artwork import Art, draw
from designs import HEART_FLAGS, PACKS
from face_tones import generate_faces


ROOT = Path(__file__).resolve().parent
CREDITS = {
    'rainbow-flag': 'Rainbow flag design by Gilbert Baker',
    'progress-flag': 'Progress Pride flag design by Daniel Quasar (CC0)',
    'intersex-inclusive-flag': 'Intersex-Inclusive Pride flag design by Valentino Vecchietti, building on the Progress Pride and Intersex Pride flags',
    'transgender-flag': 'Transgender Pride flag design by Monica Helms',
    'intersex-flag': 'Original Intersex Pride flag design credited in CREDITS.md',
    'bisexual-flag': 'Bisexual Pride flag design by Michael Page',
    'lesbian-flag': 'Five-stripe sunset design derived from Emily Gwen’s Lesbian Pride flag',
    'gay-men-flag': 'Seven-stripe design by gayflagblog, developed from Mod Hermy’s proposal',
}
MEANINGS = {
    'rainbow-flag': 'Celebrates LGBTQ+ pride and solidarity.',
    'progress-flag': 'The rainbow and chevron highlight trans people, LGBTQ+ people of colour and people affected by HIV/AIDS.',
    'intersex-inclusive-flag': 'The purple circle on yellow adds intersex visibility to the Progress Pride flag.',
    'lesbian-flag': 'Celebrates lesbian pride and community.',
    'gay-men-flag': 'Celebrates pride and community among gay men.',
    'bisexual-flag': 'Celebrates bisexual people, who can be attracted to more than one gender.',
    'transgender-flag': 'Celebrates trans people and communities.',
    'intersex-flag': 'Celebrates people born with variations in sex characteristics.',
    'nonbinary-flag': 'Celebrates people whose gender is outside or goes beyond exclusively man or woman.',
    'pansexual-flag': 'Celebrates people who can be attracted to someone regardless of gender.',
    'polysexual-flag': 'Celebrates people who can be attracted to several genders.',
    'omnisexual-flag': 'Celebrates people who can be attracted to people of all genders, with gender sometimes shaping that attraction.',
    'asexual-flag': 'Celebrates asexual people, who experience little or no sexual attraction.',
    'aromantic-flag': 'Celebrates aromantic people, who experience little or no romantic attraction.',
    'aroace-flag': 'Celebrates people who are both aromantic and asexual.',
    'demisexual-flag': 'Celebrates people who may feel sexual attraction after forming a close emotional bond.',
    'demiromantic-flag': 'Celebrates people who may feel romantic attraction after forming a close emotional bond.',
    'genderfluid-flag': 'Celebrates people whose gender can change over time.',
    'genderqueer-flag': 'Celebrates people whose gender falls outside conventional categories or expectations.',
    'agender-flag': 'Celebrates people who experience little or no gender.',
    'demigirl-flag': 'Celebrates people who identify partly as a girl or woman.',
    'demiboy-flag': 'Celebrates people who identify partly as a boy or man.',
    'abrosexual-flag': 'Celebrates people whose sexual attraction or orientation can shift over time.',
    'rainbow-heart': 'Sends love and support to LGBTQ+ people.',
    'trans-heart': 'Sends love and support to trans people.',
    'bi-heart': 'Sends love and support to bisexual people.',
    'lesbian-heart': 'Sends love and support to lesbians.',
    'nonbinary-heart': 'Sends love and support to nonbinary people.',
    'ace-heart': 'Sends love and support to asexual people.',
    'love-is-love': 'Celebrates love and solidarity across the LGBTQ+ community.',
    'rainbow': 'A rainbow for LGBTQ+ pride and celebration.',
    'trans-symbol': 'A symbol of transgender identity and solidarity.',
    'neurodiversity-infinity': 'Celebrates the diversity of how people think and experience the world.',
    'autistic-infinity': 'Gold infinity symbol for autistic acceptance and pride.',
    'adhd-butterfly': 'A butterfly motif used by some people to express ADHD pride.',
    'text-please': 'Writing is easier for me right now.',
    'low-sensory': 'A quieter, lower-stimulation space would help.',
    'on-hold': 'The call or conversation is temporarily paused.',
    'busy': 'I can receive messages, but I may reply later.',
}


def new_pack(key, items):
    for icon in items:
        art = Art(f'km-{key}-{icon.slug}')
        drawn = ACCESS_DRAWINGS[icon.slug](art) if icon.design == 'access-signal' else draw(art, icon)
        title = escape(icon.label)
        meaning = icon.description or MEANINGS.get(icon.slug, icon.label)
        flag = HEART_FLAGS.get(icon.slug)
        if flag:
            meaning = f'Sends love and solidarity in the colours of the {flag.label}.'
        credit = CREDITS.get(flag.slug if flag else icon.slug)
        token = icon.unicode or f':fs_{key}_{icon.slug.replace("-", "_")}:'
        entry = {
            'slug': icon.slug, 'label': icon.label, 'keywords': icon.keywords,
            'description': meaning, 'file': f'{icon.slug}.svg',
        }
        if key == 'availability':
            entry['status'] = icon.slug
        elif icon.unicode:
            entry['unicode'] = token
        else:
            entry['shortcode'] = token
        if credit:
            entry['credit'] = credit
        detail = f"{meaning.rstrip('.')}. {credit}" if credit else meaning
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="{title}">\n'
            f'  <title>{title}</title>\n'
            f'  <desc>{escape(detail)}</desc>\n'
            f'  <defs>{"".join(art.defs)}</defs>\n  {drawn}\n</svg>\n'
        )
        yield entry, svg.encode()


def room_signals():
    folder = ROOT / 'neurodiversity'
    manifest = json.loads((folder / 'room-signals.json').read_text())
    for icon in manifest['icons']:
        slug = icon['slug']
        file = f'{slug}.svg'
        data = (folder / 'svg' / file).read_bytes()
        if sha256(data).hexdigest() != icon['sha256']:
            raise ValueError(f'Room Signals source digest changed for {file}')
        yield {
            'slug': slug, 'label': icon['title'], 'keywords': icon['keywords'],
            'description': icon['description'], 'file': file,
            'shortcode': f':fs_{slug.replace("-", "_")}:',
            'source': manifest['roomSignalsSource'],
        }, data


def encode_json(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode()


def gallery_groups(packs):
    for pack in packs:
        key, label, items = pack['id'], pack['label'], pack['icons']
        yield f'<section id="{key}"><h2>{label}</h2><ul class="icons">'
        for item in items:
            name = escape(item['label'])
            terms = escape(item['keywords'], quote=True)
            path = f'{key}/svg/{item["file"]}'
            meaning = escape(item.get('description', item['label']), quote=True)
            token = escape(item.get('shortcode') or item.get('unicode') or item['status'])
            yield (
                f'<li data-search="{terms} {meaning}" data-tone="{item.get("tone", "")}">'
                f'<a href="{path}" title="{meaning}"><div class="sample"><img src="{path}" alt="" loading="lazy" width="64" height="64"></div>'
                f'<span class="name">{name}</span></a><code>{token}</code></li>'
            )
        yield '</ul></section>'


def build(source):
    out = {}
    packs = []
    for key, label, icons in (
        *((key, label, new_pack(key, icons)) for key, (label, icons) in PACKS.items()),
        ('face-tones', 'Face skin tones', generate_faces(source)),
    ):
        if key == 'neurodiversity':
            icons = chain(icons, room_signals())
        entries = []
        for item, data in icons:
            name = item['file']
            root = xml.fromstring(data)
            assert root.tag == '{http://www.w3.org/2000/svg}svg'
            out[ROOT / key / 'svg' / name] = data
            entries.append({**item, 'bytes': len(data), 'sha256': sha256(data).hexdigest()})
        pack = {'id': key, 'label': label, 'version': 1, 'license': 'MIT', 'icons': entries}
        packs.append(pack)
        out[ROOT / key / 'manifest.json'] = encode_json(pack)
    out[ROOT / 'index.html'] = (ROOT / 'gallery.html.in').read_text().replace(
        '<!-- ICON PACKS -->', '\n'.join(gallery_groups(packs))).encode()
    return out


def main():
    parser = argparse.ArgumentParser(description='Build the KithMoot SVG library.')
    parser.add_argument('--check', action='store_true', help='Check generated files against their source')
    parser.add_argument('--forgemoji', type=Path, default=ROOT.parent / 'forgemoji')
    args = parser.parse_args()
    outputs = build(args.forgemoji)
    stale = [file.relative_to(ROOT) for file, data in outputs.items()
             if not file.is_file() or file.read_bytes() != data]
    unexpected = [file.relative_to(ROOT) for file in ROOT.glob('*/svg/*.svg') if file not in outputs]
    if unexpected:
        parser.exit(1, 'Unexpected SVGs: ' + ', '.join(map(str, unexpected)) + '\n')
    if args.check and stale:
        parser.exit(1, 'Stale outputs: ' + ', '.join(map(str, stale)) + '\n')
    if not args.check:
        for file, data in outputs.items():
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
    print(f'{"Verified" if args.check else "Built"} {sum(file.suffix == ".svg" for file in outputs)} SVGs.')


if __name__ == '__main__':
    main()
