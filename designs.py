from dataclasses import dataclass


@dataclass(frozen=True)
class Icon:
    slug: str
    label: str
    keywords: str
    design: str
    palette: str = ''
    unicode: str = ''
    motif: str = ''


# Palettes run from the hoist's top to bottom. An optional weight gives the
# band's relative height. Keep the field colours separate from SVG lighting.
PALETTES = {
    'rainbow': 'e40303 ff8c00 ffed00 008026 24408e 732982',
    'lesbian': 'd52d00 ff9a56 ffffff d362a4 a30262',
    'gay-men': '078d70 26ceaa 98e8c1 ffffff 7bade2 5049cc 3d1a78',
    'bi': 'd60270:2 9b4f96 0038a8:2',
    'trans': '5bcffa f5abb9 ffffff f5abb9 5bcffa',
    'pan': 'ff218c ffd800 21b1ff',
    'polysexual': 'f61cb9 07d569 1c92f6',
    'omni': 'ff9bcd ff53bf 200044 675cfe 8ea5ff',
    'ace': '17141b a3a3a3 ffffff 800080',
    'aro': '3da542 a7d379 ffffff a9a9a9 17141b',
    'aroace': 'e28c00 eccd00 ffffff 62aedc 203856',
    'demisexual': 'ffffff:2 6e0070 d2d2d2:2',
    'demiromantic': 'ffffff:2 3da542 d2d2d2:2',
    'intersex': 'ffd800',
    'nonbinary': 'fff430 ffffff 9c59d1 242128',
    'genderfluid': 'ff75a2 ffffff be18d6 17141b 333ebd',
    'genderqueer': 'b57edc ffffff 4a8123',
    'agender': '17141b b9b9b9 ffffff b8f483 ffffff b9b9b9 17141b',
    'demigirl': '7f7f7f c4c4c4 fdadc8 ffffff fdadc8 c4c4c4 7f7f7f',
    'demiboy': '7f7f7f c4c4c4 9bd8f0 ffffff 9bd8f0 c4c4c4 7f7f7f',
    'abrosexual': '46d294 a3e9b5 ffffff efb2d1 e35c8f',
}

PRIDE_FLAGS = (
    Icon('rainbow-flag', 'Rainbow Pride flag', 'gay queer LGBTQIA+ Gilbert Baker six colour', 'flag', 'rainbow', '🏳️‍🌈'),
    Icon('progress-flag', 'Progress Pride flag', 'Daniel Quasar rainbow chevron inclusive QPOC', 'progress', 'rainbow'),
    Icon('intersex-inclusive-flag', 'Intersex-Inclusive Pride flag', 'Valentino Vecchietti Progress rainbow chevron inclusive', 'inclusive', 'rainbow'),
    Icon('lesbian-flag', 'Lesbian Pride flag', 'sapphic sunset five stripe orange pink', 'flag', 'lesbian'),
    Icon('gay-men-flag', 'Gay Men’s Pride flag', 'MLM gay man vincian teal blue', 'flag', 'gay-men'),
    Icon('bisexual-flag', 'Bisexual Pride flag', 'bi m-spec pink purple blue', 'flag', 'bi'),
    Icon('transgender-flag', 'Transgender Pride flag', 'trans Monica Helms blue pink white', 'flag', 'trans', '🏳️‍⚧️'),
    Icon('intersex-flag', 'Intersex Pride flag', 'intersex yellow purple circle', 'intersex', 'intersex'),
    Icon('nonbinary-flag', 'Nonbinary Pride flag', 'non-binary enby yellow purple', 'flag', 'nonbinary'),
    Icon('pansexual-flag', 'Pansexual Pride flag', 'pan m-spec magenta yellow cyan', 'flag', 'pan'),
    Icon('polysexual-flag', 'Polysexual Pride flag', 'ply m-spec pink green blue', 'flag', 'polysexual'),
    Icon('omnisexual-flag', 'Omnisexual Pride flag', 'omni m-spec pink violet', 'flag', 'omni'),
    Icon('asexual-flag', 'Asexual Pride flag', 'ace a-spec black grey white purple', 'flag', 'ace'),
    Icon('aromantic-flag', 'Aromantic Pride flag', 'aro a-spec green white grey black', 'flag', 'aro'),
    Icon('aroace-flag', 'Aroace Pride flag', 'aromantic asexual sunset a-spec orange blue', 'flag', 'aroace'),
    Icon('demisexual-flag', 'Demisexual Pride flag', 'demi ace a-spec black triangle purple', 'demi', 'demisexual'),
    Icon('demiromantic-flag', 'Demiromantic Pride flag', 'demi aro a-spec black triangle green', 'demi', 'demiromantic'),
    Icon('genderfluid-flag', 'Genderfluid Pride flag', 'fluid pink white purple black blue', 'flag', 'genderfluid'),
    Icon('genderqueer-flag', 'Genderqueer Pride flag', 'queer gender lavender white green', 'flag', 'genderqueer'),
    Icon('agender-flag', 'Agender Pride flag', 'genderless neutral black white green', 'flag', 'agender'),
    Icon('demigirl-flag', 'Demigirl Pride flag', 'demiwoman demigender grey pink', 'flag', 'demigirl'),
    Icon('demiboy-flag', 'Demiboy Pride flag', 'demiman demigender grey blue', 'flag', 'demiboy'),
    Icon('abrosexual-flag', 'Abrosexual Pride flag', 'abro fluid orientation watermelon green pink', 'flag', 'abrosexual'),
)

EXISTING_HEARTS = (
    Icon('rainbow-heart', 'Rainbow Pride heart', 'love solidarity support rainbow queer', 'heart', 'rainbow'),
    Icon('trans-heart', 'Trans Pride heart', 'love support transgender pink blue white', 'heart', 'trans'),
    Icon('bi-heart', 'Bi Pride heart', 'love support bisexual pink purple blue', 'heart', 'bi'),
    Icon('lesbian-heart', 'Lesbian Pride heart', 'love support lesbian sapphic sunset', 'heart', 'lesbian'),
    Icon('nonbinary-heart', 'Nonbinary Pride heart', 'love support non-binary enby', 'heart', 'nonbinary'),
    Icon('ace-heart', 'Ace Pride heart', 'love support asexual purple', 'heart', 'ace'),
)

EXISTING_HEART_PALETTES = {icon.palette for icon in EXISTING_HEARTS}
HEART_FLAGS = {
    flag.slug.removesuffix('-flag') + '-heart': flag for flag in PRIDE_FLAGS
    if flag.design != 'flag' or flag.palette not in EXISTING_HEART_PALETTES
}
PRIDE_HEARTS = tuple(
    Icon(slug, flag.label.removesuffix('flag') + 'heart',
         f'love support solidarity {flag.keywords}', 'heart', flag.palette, motif=flag.design)
    for slug, flag in HEART_FLAGS.items()
)

PACKS = {
    'pride': ('LGBTQ+ Pride', (
        *PRIDE_FLAGS,
        *EXISTING_HEARTS,
        *PRIDE_HEARTS,
        Icon('love-is-love', 'Love is love', 'two hearts support solidarity celebration', 'double-heart'),
        Icon('rainbow', 'Pride rainbow', 'arc clouds celebration colourful solidarity', 'rainbow', 'rainbow'),
        Icon('trans-symbol', 'Transgender symbol', 'trans gender equality', 'trans-symbol', unicode='⚧️'),
    )),
    'neurodiversity': ('Neurodiversity', (
        Icon('neurodiversity-infinity', 'Neurodiversity infinity', 'neurodivergent rainbow infinity neurodiversity pride', 'infinity'),
        Icon('autistic-infinity', 'Autistic gold infinity', 'autistic autism acceptance Au infinity', 'gold-infinity'),
        Icon('adhd-butterfly', 'ADHD butterfly', 'ADHD attention deficit hyperactivity butterfly community', 'butterfly'),
        Icon('text-please', 'Text please', 'writing written instructions access preference communication', 'text'),
        Icon('low-sensory', 'Low-sensory support', 'headphones sensory access quieter space accommodation', 'headphones'),
    )),
    'availability': ('Availability', (
        Icon('on-hold', 'On Hold', 'pause call waiting', 'hold'),
        Icon('busy', 'Busy', 'unavailable do not disturb presence', 'busy'),
    )),
}
