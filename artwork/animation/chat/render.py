"""Draw each pose as independent Bézier geometry. Render with librsvg and encode with FFmpeg."""
from math import sin, cos, pi
from pathlib import Path
import json
from subprocess import run
from tempfile import TemporaryDirectory
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[2] / 'app/public/chat-art'
PACK = json.loads((HERE/'pack.json').read_text())
INK, WHITE, YELLOW, BLUE, RED, MINT, ORANGE = '#1b233e', '#fffaf1', '#ffd553', '#679aff', '#ff516b', '#54debc', '#ff923a'


def path(d, fill=INK, edge=INK, w=9):
    return f'<path fill="{fill}" stroke="{edge}" stroke-width="{w}" d="{d}"/>'


def line(d, c=INK, w=9):
    return path(d, 'none', c, w)


def oval(x,y,a,b,fill=WHITE,w=9):
    return f'<ellipse cx="{x}" cy="{y}" rx="{a}" ry="{b}" fill="{fill}" stroke="{INK}" stroke-width="{w}"/>'


def group(shape, transform):
    return f'<g transform="{transform}">{shape}</g>'


def reflect(part):
    return part + group(part, 'translate(512) scale(-1 1)')


def eye(x,y,r,dx=0,open_eye=1):
    if open_eye < .15:
        return line(f'M{x-r} {y}q{r} 26 {r*2} 0',INK,12)
    return group(oval(0,0,r,1.14*r) + oval(dx,4,.64*r,.76*r,INK,0) +
                 oval(dx-r*.18,-r*.2,r*.23,r*.23,WHITE,0),f'translate({x} {y}) scale(1 {open_eye})')


def heart():
    return path('M256 349C230 329 82 250 82 161C82 59 197 33 256 118C315 33 430 59 430 161C430 250 282 329 256 349Z','url(#rose)')


def cup():
    return line('M318 258C423 202 413 348 321 328',INK,24)+line('M318 258C411 214 413 338 321 328',WHITE,10)+path('M154 216Q160 353 189 359Q250 379 306 359Q338 341 344 216Z',WHITE)+oval(249,216,95,26,'#99512e')+group(heart(),'translate(190 255) scale(.23)')


def sticker(slug):
    if slug=='breaking-up':
        return ''.join(path(f'M{x} 332V{y}h51V332Z',c) for x,y,c in [(90,270,RED),(181,206,ORANGE),(272,137,WHITE),(363,65,WHITE)])+line('M230 47L158 144L228 160L138 251',INK,31)+line('M230 47L158 144L228 160L138 251',YELLOW,13)
    if slug=='hear-you':
        return reflect(line('M135 105Q46 202 135 290M168 143Q111 204 168 253',BLUE,20))+path('M256 62Q199 62 199 125V210C199 280 313 280 313 210V125Q313 62 256 62Z',MINT)+line('M170 218C170 336 342 336 342 218M256 307V355M209 355H303',INK,15)+line('M223 138H245M223 175H245',WHITE,11)
    if slug=='sharing-screen':
        return path('M69 64H443V295H69ZM229 296H283V347H229Z',BLUE)+line('M188 349H324',INK,17)+path('M174 245V180Q174 151 251 151V97L350 177 251 254V203Q206 185 174 245Z',WHITE)+oval(426,83,36,36,RED)+oval(426,83,11,11,WHITE,0)
    if slug=='take-notes':
        page=path('M117 73H358V357H117Z',WHITE)+line('M165 150H308M165 207H304M165 265H248',BLUE,10)
        return group(page+''.join(line(f'M{x} 52V99',INK,16) for x in range(153,338,45)),'rotate(-7 236 212)')+path('M275 288L304 219 418 91 461 131 347 262Z',YELLOW)+path('M275 288L302 224 344 261Z',ORANGE)
    if slug=='kettle':
        return cup()+''.join(line(f'M{x} 157c-50 -42 51 -49 4 -98',BLUE,14) for x in (187,252,317))
    if slug=='back-five':
        return oval(256,205,153,153,WHITE)+path('M256 205V63Q326 63 366 118Z',RED,RED,0)+line('M256 89V205L344 152',INK,16)+oval(256,205,15,15,BLUE)+reflect(line('M108 82L139 53',INK,22))
    if slug=='sending-hugs':
        return heart()+reflect(oval(195,174,11,18,INK)+line('M87 231Q82 288 222 282',INK,57)+line('M87 231Q82 288 222 282',ORANGE,38))+line('M225 197Q256 228 287 197')
    raise KeyError(slug)


def action(slug,t):
    phase=t*2*pi
    b=sin(phase)
    blink=max(.08,1-abs(sin(phase/2))**140)
    if slug=='on-mute':
        # Jaw cycles while speaking, then falls silent as the left ear folds.
        fold=max(0,-b)
        ear=path('M165 181Q48 70 95 34Q151 5 209 164Z',ORANGE)+line('M120 69L175 151','#d25735',18)
        ears=group(ear,f'rotate({-58*fold} 186 163)')+group(ear,'translate(512) scale(-1 1)')
        mouth=oval(256,314,38,6+18*max(0,b)*abs(sin(phase*4)),INK,2)
        head=oval(256,228,123,137,ORANGE)+path('M206 130Q159 55 251 89L240 39Q320 57 303 120Z')+reflect(eye(208,194,34,int(10*fold),blink))+oval(256,292,116,69,'#ffe1ac')+reflect(oval(210,272,10,14,INK,1))+mouth
        muted=oval(407,289,59,59,RED)+line('M407 260V292M385 286Q386 317 422 306M407 310V321',WHITE,12)+line('M367 248L447 328',INK,15)+line('M367 248L447 328',WHITE,8)
        return group(ears+head,f'rotate({b*4} 256 294)')+muted
    if slug=='rabbit-brb':
        # Anticipation, dash, reach for the mug, then a return from the right.
        away=sin(pi*t)**4
        x=510*away
        reach=max(0,1-abs(t-.53)*9)
        ears=reflect(oval(194,120,36,100)+oval(194,107,14,64,'#f79ba8',0))
        head=oval(256,255,133,111)+reflect(eye(207,243,25,9,blink))+oval(256,283,19,11,RED)+line('M220 305Q235 323 256 294Q276 323 291 305')
        return group(ears+head,f'translate({x-40} {10*sin(phase*3)}) rotate({b*14} 256 261)')+group(cup(),f'translate({273+120*reach} 161) scale(.56)')+oval(580-129*reach,301,46,32)
    if slug=='badger-clap':
        spread=(1-cos(phase*3))*.5
        head=reflect(oval(150,104,55,55,INK))+oval(256,202,153,148,'#ebecef')
        stripe=path('M128 132Q173 61 228 255L178 253Q102 192 128 132Z')
        head+=reflect(stripe+eye(181,177,29,7))+oval(256,239,42,28,INK,2)+line('M212 266Q256 316 300 266')
        paw=oval(218-90*spread,323+14*spread,43,60,'#718398')
        return group(head,f'translate(0 {6*b})')+reflect(paw)+reflect(line('M63 158L28 144M64 205L27 215',ORANGE,13))
    if slug=='coffee-nap':
        sleepy=sin(pi*t)**6
        ear=path('M156 171Q12 114 51 180Q70 261 148 265Z',MINT)
        head=reflect(ear)+oval(256,180,144,134,MINT)+reflect(eye(198,171,41,4,1-sleepy))+oval(256,235,23,14+13*sleepy,INK)
        laptop=path('M100 249H367L348 367H120Z','#8fa4cc')+oval(235,307,19,19,WHITE,0)
        return group(head,f'translate(0 {91*sleepy}) rotate({9*sleepy} 256 225)')+laptop+group(cup(),'translate(306 180) scale(.51)')
    if slug=='spider-peek':
        up=sin(pi*t)**2
        head=oval(256,196,151,120,'#38415b')+eye(191,168,62,18*b,blink)+eye(321,168,62,18*b,blink)+reflect(eye(122,229,21,5))
        return group(head,f'translate(0 {179-197*up})')+path('M64 278H448V388H64Z',MINT)+reflect(line('M44 321Q66 230 88 300M93 321Q113 250 133 304',INK,17))+line('M213 330H299',WHITE,14)
    raise KeyError(slug)


def frame(slug, caption, active, t):
    pose = action(slug,t) if active else sticker(slug)
    # A light keyline keeps dark features readable on dark chat backgrounds.
    size=min(49, int(660/len(caption)))
    label=path('M60 374H452Q490 374 490 421V433Q490 477 452 477H60Q22 477 22 433V421Q22 374 60 374Z',INK,WHITE,9)
    label+=f'<text x="256" y="{425+size*.34}" font-family="DejaVu Sans,Arial,sans-serif" font-weight="900" font-size="{size}" fill="white" text-anchor="middle">{escape(caption)}</text>'
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" stroke-linecap="round" stroke-linejoin="round">
    <defs><radialGradient id="rose" cx=".4" cy=".25" r=".8"><stop stop-color="#ff94aa"/><stop offset="1" stop-color="#ed154d"/></radialGradient>
    <clipPath id="safe"><rect x="12" y="12" width="488" height="426" rx="48"/></clipPath></defs>
    <g clip-path="url(#safe)">{pose}</g>{label}</svg>'''


if __name__=='__main__':
    with TemporaryDirectory() as temp:
        for slug, title, keywords, caption, active in PACK:
            for i in range(40 if active else 1):
                data=frame(slug, caption, active, i/40).encode()
                png=run(['rsvg-convert'], input=data, capture_output=True,check=True).stdout
                if active:
                    (Path(temp)/f'{i:02}.png').write_bytes(png)
                if i==(11 if active else 0):
                    (OUT/f'{slug}.png').write_bytes(png)
            if active:
                run(['ffmpeg','-v','error','-y','-framerate','20','-i',temp+'/%02d.png','-filter_complex',
                     'split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=dither=none',
                     '-loop','0','-gifflags','-offsetting-transdiff',str(OUT/f'{slug}.gif')],check=True)
