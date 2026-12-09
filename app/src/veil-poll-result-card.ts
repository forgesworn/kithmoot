import { pollResultDate, pollResultTurnout, type PollResult } from './veil-poll-result.js'

export const POLL_CARD_PIXELS = 1080
const fonts = 'system-ui, sans-serif'
const background = '#101b25', text = '#f0f6fa', soft = '#b2c3cf'
const yes = '#4cd7c5', no = '#aebdf5'
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function linesFor(ctx: CanvasRenderingContext2D, question: string, maxWidth: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of question.trim().split(/\s+/u)) {
    const joined = line ? line + ' ' + word : word
    if (ctx.measureText(joined).width <= maxWidth) { line = joined; continue }
    if (line) lines.push(line)
    line = ''
    // The question may be an unbroken name, URL or text with no word spaces.
    for (const { segment } of graphemes.segment(word)) {
      if (line && ctx.measureText(line + segment).width > maxWidth) { lines.push(line); line = '' }
      line += segment
    }
  }
  if (line) lines.push(line)
  return lines
}

export async function renderPollResultPng(result: PollResult): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = POLL_CARD_PIXELS
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('Image generation is unavailable in this browser.')

  ctx.fillStyle = background
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.textBaseline = 'alphabetic'
  ctx.font = '600 36px ' + fonts
  ctx.fillStyle = yes
  ctx.fillText('KithMoot', 76, 114)
  ctx.fillStyle = soft
  ctx.font = '400 30px ' + fonts
  ctx.fillText('Veil poll result', 76, 168)
  ctx.strokeStyle = '#384957'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(76, 207)
  ctx.lineTo(1004, 207)
  ctx.stroke()

  let size = 74, lines: string[]
  do {
    ctx.font = '600 ' + size + 'px ' + fonts
    lines = linesFor(ctx, result.question, 928)
    if (lines.length * size * 1.19 <= 375) break
    size -= 2
  } while (size >= 24)
  ctx.fillStyle = text
  ctx.textAlign = 'center'
  ctx.direction = 'inherit'
  for (const [index, line] of lines.entries()) ctx.fillText(line, 540, 253 + size + index * size * 1.19, 928)
  ctx.textAlign = 'left'
  ctx.direction = 'ltr'

  function count(label: string, votes: number, left: number, colour: string): void {
    if (!ctx) return
    ctx.fillStyle = '#1d2d3a'
    ctx.beginPath()
    ctx.roundRect(left, 646, 452, 220, 28)
    ctx.fill()
    ctx.fillStyle = colour
    ctx.font = '600 34px ' + fonts
    ctx.fillText(label, left + 34, 714)
    ctx.fillStyle = text
    ctx.font = '600 90px ' + fonts
    ctx.fillText(String(votes), left + 34, 816)
  }
  count('Yes', result.ayes, 76, yes)
  count('No', result.noes, 552, no)
  ctx.fillStyle = text
  ctx.font = '600 35px ' + fonts
  ctx.fillText(pollResultTurnout(result), 76, 951)
  ctx.fillStyle = soft
  ctx.font = '400 30px ' + fonts
  ctx.fillText('Closed ' + pollResultDate(result), 76, 1003)

  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('The poll image could not be rendered.')), 'image/png')
  })
}
