from artwork import circle, path, rect, stroke


def shade(art, name, light, dark):
    return art.gradient(name, [('0', light), ('1', dark)])


def outlined(d, fill, edge, width=2.5):
    return path(d, fill, f'stroke="{edge}" stroke-width="{width}" stroke-linejoin="round"')


def dim_the_lights(art):
    metal = shade(art, 'metal', '#a7c9f7', '#6267bc')
    light = art.gradient('light', [('0', '#ffcb60'), ('1', '#ffcb60', '.11')])
    return (
        path('M34 21L62 47Q49 56 22 51L27 25Z', light)
        + stroke('M13 53V25C13 15 20 11 26 12L31 14', '#383967', 6)
        + stroke('M12 49V24C12 17 17 13 22 12', '#8a99d5', 2)
        + outlined('M6 57V54Q6 51 10 51H24Q28 51 28 54V57Z', metal, '#383967')
        + outlined('M24 13L28 9Q32 5 38 9L48 16L30 33L24 23Q21 17 24 13Z', metal, '#383967')
        + outlined('M30 33L48 16Q52 21 44 29Q35 37 30 33Z', '#ffd478', '#383967')
        + stroke('M28 15L31 11Q34 9 37 12', '#dbebff', 2)
    )


def no_flashing(art):
    spark = shade(art, 'spark', '#fff2a1', '#e68f2d')
    stop = shade(art, 'stop', '#ff9f9b', '#e55366')
    return (
        outlined('M32 7L38 23L55 19L45 32L54 46L38 41L32 57L26 41L10 46L19 32L9 20L26 23Z',
                 spark, '#834424')
        + stroke('M32 16L34 24M18 23L23 26', '#fff7cb', 2)
        + stroke('M10 9L54 55', '#652740', 9.5)
        + stroke('M10 9L54 55', '#fff1e9', 6.7)
        + stroke('M10 9L54 55', stop, 4.6)
    )


def one_speaker(art):
    metal = shade(art, 'metal', '#8ff0ff', '#4597e6')
    badge = shade(art, 'badge', '#fff0ab', '#f1b85c')
    return (
        stroke('M11 28V33C11 44 18 50 27 50S43 44 43 33V28M27 50V57M18 57H36',
               '#253a69', 4.8)
        + rect(17, 6, 20, 36, metal, 'rx="10" stroke="#253a69" stroke-width="2.5"')
        + stroke('M21.5 18V15.5Q21.5 11 26 10.5', '#d9fbff', 2)
        + stroke('M31 21H36M31 28H36M31 35H34', '#2c5695', 2.2)
        + circle(48, 47, 11, badge, 'stroke="#583e47" stroke-width="2.5"')
        + stroke('M46 44L49 41V52', '#583e47', 2.6)
    )


def use_aac(art):
    case = shade(art, 'case', '#72e5ca', '#2da297')
    screen = shade(art, 'screen', '#f3fff0', '#a9e7e1')
    keys = (
        (13, 22, '#579fda'), (25, 22, '#e380ae'),
        (13, 35, '#ffc66a'), (25, 35, '#57b79b'),
    )
    return (
        rect(7, 12, 34, 45, case, 'rx="7" stroke="#234756" stroke-width="2.5"')
        + rect(11, 18, 26, 30, screen, 'rx="3.5"')
        + ''.join(rect(x, y, 9, 9, colour, 'rx="2"') for x, y, colour in keys)
        + stroke('M21 52H27', '#d7fff2', 2)
        + outlined('M41 6H53Q59 6 59 13V22Q59 28 53 28H47L39 34L41 28Q35 27 35 21V13Q35 6 41 6Z',
                   '#fff0c6', '#624d59')
        + stroke('M42 14H52M42 20H49', '#805870', 2.5)
    )


def read_aloud(art):
    paper = shade(art, 'paper', '#fff8d9', '#f5c98f')
    return (
        outlined('M7 25Q18 20 29 29Q39 22 51 25L57 51Q44 47 30 55Q18 49 5 52Z',
                 '#4b8eaf', '#2c3956')
        + outlined('M11 22Q20 18 29 25Q36 20 43 21L51 46Q41 43 30 51Q19 44 9 47Z',
                   paper, '#5b4449')
        + stroke('M29 25L30 50M14 31Q20 30 25 34M14 37Q20 36 25 40M35 32Q39 29 43 30M36 39Q39 37 43 37',
                 '#95614e', 2)
        + stroke('M36 13Q43 13 46 19M40 6Q51 7 54 18M48 4Q57 7 60 15', '#276d82', 3.2)
        + stroke('M36 12Q43 12 46 18M40 5Q51 6 54 17M48 3Q57 6 60 14', '#71ddd4', 1.5)
    )


def rephrase(art):
    berry = shade(art, 'berry', '#ffa8ce', '#d76c9d')
    blue = shade(art, 'blue', '#b6eaff', '#67acdc')
    return (
        outlined('M12 8H31Q37 8 37 14V23Q37 29 31 29H19L11 36L12 29Q6 29 6 23V14Q6 8 12 8Z',
                 berry, '#563c69')
        + stroke('M13 16H29M13 22H24', '#672e5d', 2.5)
        + outlined('M32 34H52Q58 34 58 40V48Q58 54 52 54H51L53 60L43 54H32Q26 54 26 48V40Q26 34 32 34Z',
                   blue, '#344c70')
        + stroke('M33 42H50M38 48H50', '#324c73', 2.5)
        + stroke('M44 10C51 11 55 17 53 26M47 22L53 28L59 22', '#464378', 3.6)
        + stroke('M44 9C51 10 55 16 53 24', '#c7bafb', 1.5)
    )


def show_example(art):
    frame = shade(art, 'frame', '#ffe0a6', '#f9ad61')
    sky = shade(art, 'sky', '#acf3da', '#6fc7cf')
    return (
        outlined('M11 9L48 6L52 43L15 47Z', '#a19bd9', '#423a69')
        + stroke('M17 14L39 12', '#e0dafc', 2)
        + rect(7, 19, 49, 36, frame, 'rx="5" stroke="#674054" stroke-width="2.5"')
        + rect(12, 24, 39, 24, sky, 'rx="2"')
        + circle(41, 31, 4, '#fff2b2')
        + path('M12 44L23 31L34 42L40 37L51 46V48H12Z', '#257878')
        + path('M18 37L23 31L29 37L24 36L22 39Z', '#f7fbec')
        + stroke('M15 51H36', '#ffeac1', 1.8)
    )


def no_rush(art):
    bubble = shade(art, 'bubble', '#bdb3f5', '#8182cf')
    moon = shade(art, 'moon', '#fff3b4', '#f4be73')
    return (
        outlined('M12 18H51Q58 18 58 26V45Q58 53 50 53H25L13 61L15 53H12Q5 53 5 45V26Q5 18 12 18Z',
                 bubble, '#443d70')
        + stroke('M10 31V27Q10 23 14 23H19', '#eee3ff', 2)
        + circle(16, 38, 2.6, '#fff8f1')
        + circle(25, 38, 2.6, '#fff8f1')
        + circle(34, 38, 2.6, '#fff8f1')
        + outlined('M44 5C32 7 29 22 38 29C46 36 57 31 59 22C49 28 38 17 44 5Z',
                   moon, '#634776')
        + stroke('M52 7V15M48 11H56', '#c98c4a', 2.5)
    )


def quiet_company(art):
    coral = shade(art, 'coral', '#ffc4b3', '#e68185')
    mint = shade(art, 'mint', '#bbefce', '#64bcae')
    return (
        stroke('M20 24C25 19 17 17 20 11M28 21C32 17 26 14 29 8M44 23C49 19 42 16 45 11',
               '#7d7098', 2.5)
        + stroke('M51 34H55C62 34 61 46 53 46H50', '#326b72', 4)
        + outlined('M32 29H54L52 48Q51 54 44 54H40Q33 54 32 48Z', mint, '#32616d')
        + stroke('M10 34H7C1 34 2 47 11 47H14', '#955069', 4)
        + outlined('M11 27H36L35 47Q34 55 27 55H20Q13 55 12 47Z', coral, '#81405e')
        + stroke('M16 32H29M39 34H49', '#fff2df', 2)
        + stroke('M11 58H37M41 57H55', '#5b4c75', 2.5)
    )


def help_me_start(art):
    steps = shade(art, 'steps', '#8ae2ba', '#449897')
    arrow = shade(art, 'arrow', '#fff8b8', '#f9bd59')
    return (
        outlined('M6 57V45H23V35H40V25H57V57Z', steps, '#28546a')
        + stroke('M8 48H24M25 38H41M42 28H55', '#dcf8dc', 2)
        + stroke('M23 46V55M40 36V55', '#307a7b', 2)
        + outlined('M12 33L26 19L21 14L42 8L36 29L31 24L17 38Z', arrow, '#785042')
    )


def time_got_away(art):
    rim = shade(art, 'rim', '#ffcf83', '#ee8a56')
    face = shade(art, 'face', '#fffbdf', '#ffd9a0')
    return (
        stroke('M8 18H24M4 29H20M7 40H20M13 51H26', '#925861', 4)
        + stroke('M8 17H23M4 28H19M7 39H19', '#f4ab7d', 1.5)
        + circle(38, 32, 22, rim, 'stroke="#634456" stroke-width="2.5"')
        + circle(38, 32, 16.5, face, 'stroke="#9a645c" stroke-width="1.25"')
        + stroke('M38 21V32L46 37', '#594157', 3.2)
        + circle(38, 32, 2.4, '#bb536b')
        + stroke('M38 18V18.2M38 46V46.2M24 32H24.2M52 32H52.2', '#99633f', 2.2)
        + stroke('M24 20Q28 15 34 13', '#ffe7b8', 1.7)
    )


def heads_up(art):
    paper = shade(art, 'paper', '#fff6e7', '#f1c9d4')
    bell = shade(art, 'bell', '#9af8ca', '#4cbba5')
    return (
        rect(7, 12, 43, 43, paper, 'rx="5" stroke="#644364" stroke-width="2.5"')
        + path('M8.5 17Q8.5 13.5 13 13.5H44Q48.5 13.5 48.5 17V25H8.5Z', '#bd6ba0')
        + stroke('M18 8V17M38 8V17', '#62436a', 3.8)
        + stroke('M15 32H21M28 32H34M15 40H21M28 40H34M15 48H21', '#9a628f', 2.6)
        + circle(47, 52, 4, '#388b85', 'stroke="#28565d" stroke-width="2"')
        + outlined('M36 49Q35 47 38 44L39 36Q40 30 47 29Q54 30 55 36L56 44Q59 47 58 49Z',
                   bell, '#28565d')
        + stroke('M44 34Q42 36 42 39', '#e4ffee', 2)
        + stroke('M47 27V30M55 25L58 23M59 31L62 30', '#326975', 2.5)
    )


def task_switching(art):
    left = shade(art, 'left', '#a1e7ff', '#68a7de')
    right = shade(art, 'right', '#ead0fa', '#ad83cc')
    bridge = shade(art, 'bridge', '#ffe0a0', '#e9a158')
    return (
        outlined('M6 44L24 42V57H6Z', left, '#365379')
        + outlined('M40 37L58 35V52L40 56Z', right, '#654683')
        + outlined('M19 43Q29 35 44 37L44 42Q30 40 19 48Z', bridge, '#81534e')
        + stroke('M23 36V45M39 30V40M22 35Q30 30 40 30', '#81534e', 2.4)
        + stroke('M12 24C17 11 37 8 49 19M44 13L51 20L41 22', '#51548c', 4)
        + stroke('M13 23C18 12 35 10 45 16', '#bbcff5', 1.5)
    )


def tics_happen(art):
    face = shade(art, 'face', '#eab7f2', '#aa83d1')
    return (
        stroke('M11 21L7 17M8 31H4M49 12L51 7M56 18L61 15', '#8554a2', 3.2)
        + outlined('M21 13C27 8 36 10 43 14C48 17 46 23 52 27Q58 31 51 35L47 37L49 43C50 51 42 56 32 56C19 56 12 49 12 36C12 25 17 22 21 13Z',
                   face, '#513967')
        + stroke('M20 28Q22 19 28 17', '#f9ddfa', 2.2)
        + stroke('M23 32Q26 28 29 32M37 28Q40 24 43 29', '#51345e', 2.7)
        + stroke('M26 44Q29 39 33 43Q36 46 40 41', '#69406e', 2.7)
        + stroke('M55 41L61 43M53 47L57 52', '#8554a2', 3.2)
    )


def written_steps(art):
    board = shade(art, 'board', '#a7d9ff', '#6398ce')
    clip = shade(art, 'clip', '#ffe6a6', '#efb068')
    return (
        rect(9, 10, 46, 49, board, 'rx="6" stroke="#344d76" stroke-width="2.5"')
        + rect(14, 15, 36, 39, '#fcf5df', 'rx="3"')
        + outlined('M22 11H26Q26 5 32 5Q38 5 38 11H42V19H22Z', clip, '#7a5053')
        + circle(32, 10, 1.5, '#955c4d')
        + stroke('M19 28H21M19 36H21M19 44H21', '#5574b2', 3.4)
        + stroke('M27 28H44M27 36H40M27 44H42', '#564f73', 2.6)
    )


def narrow_options(art):
    funnel = shade(art, 'funnel', '#aeb5f8', '#7377cc')
    return (
        circle(15, 12, 4.6, '#f3ad9e', 'stroke="#864966" stroke-width="2"')
        + rect(28, 5, 9, 9, '#a8edc8', 'rx="1.8" stroke="#397779" stroke-width="2"')
        + outlined('M48 7L54 15H42Z', '#f7cf7f', '#875544', 2)
        + outlined('M7 21H57V27L39 44V52L26 57V44L7 27Z', funnel, '#443e76')
        + stroke('M12 25H52M14 29L28 42', '#eae7ff', 2)
        + circle(33, 60, 2.7, '#44427b')
    )


DRAWINGS = {
    'dim-the-lights': dim_the_lights,
    'no-flashing': no_flashing,
    'one-speaker': one_speaker,
    'use-aac': use_aac,
    'read-aloud': read_aloud,
    'rephrase-please': rephrase,
    'show-me-an-example': show_example,
    'no-rush-to-reply': no_rush,
    'quiet-company': quiet_company,
    'help-me-start': help_me_start,
    'time-got-away': time_got_away,
    'heads-up-please': heads_up,
    'task-switching': task_switching,
    'tics-happen': tics_happen,
    'written-steps': written_steps,
    'narrow-the-options': narrow_options,
}
