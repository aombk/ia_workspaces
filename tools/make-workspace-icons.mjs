// Writes src/shared/workspaceIconSet.ts: the larger set of workspace icons,
// picked from Lucide (https://lucide.dev, ISC licence).
//
//   npm pack lucide-static@0.460.0 && tar xzf lucide-static-0.460.0.tgz
//   node tools/make-workspace-icons.mjs package
//
// Add a name below and run it again for another icon. Names are saved in
// people's workspaces, so one is never taken out. Not a dependency: only the
// shapes picked here are shipped, each flattened to a single path.
import fs from 'node:fs'
import path from 'node:path'

const GROUPS = {
  'Code and computers':
    'code-xml braces brackets binary regex variable square-function git-branch git-merge git-fork git-pull-request square-terminal app-window monitor laptop smartphone tablet tv keyboard mouse cpu microchip circuit-board memory-stick hard-drive usb cable plug router wifi bluetooth network server-cog database-zap cloud-upload webhook workflow bot brain brain-circuit sparkles puzzle toy-brick blocks component package package-open container boxes archive save printer qr-code fingerprint key shield shield-check bug-play radar satellite satellite-dish power battery-charging',
  'Art, 3D and design':
    'palette paintbrush brush paint-bucket paint-roller spray-can pen-tool pencil-ruler pipette swatch-book blend crop frame shapes triangle square circle hexagon pentagon octagon diamond pyramid cone cylinder torus box cuboid axis-3d rotate-3d scale-3d move-3d orbit drafting-compass ruler grid-3x3 layout-grid layout-dashboard layout-template origami wand-sparkles sticker stamp signature type',
  'Sound, picture and film':
    'audio-lines audio-waveform music-4 piano keyboard-music guitar drum mic mic-vocal headphones speaker volume-2 sliders-vertical sliders-horizontal radio boom-box cassette-tape disc-3 disc-album metronome podcast camera video clapperboard projector monitor-play images gallery-horizontal-end aperture scan-eye tv-minimal-play',
  'Writing and office':
    'file-text file-code files folder-open folder-git-2 folder-kanban folder-heart notebook notebook-pen notepad-text book-open book-marked library newspaper scroll-text quote bookmark paperclip clipboard-list list-todo square-kanban kanban calendar-days clock alarm-clock timer hourglass mail inbox send message-circle messages-square phone-call megaphone bell presentation languages briefcase building building-2 landmark gavel scale signpost printer-check sticky-note highlighter pencil',
  'Numbers and money':
    'chart-line chart-pie chart-column chart-network chart-spline chart-candlestick trending-up activity gauge calculator sigma pi percent infinity divide table-2 coins banknote credit-card wallet piggy-bank receipt-text bitcoin circle-dollar-sign euro hand-coins',
  'Shops and home':
    'shopping-cart shopping-bag shopping-basket store gift tag ticket barcode house door-open bed sofa lamp lamp-desk bath washing-machine refrigerator cooking-pot utensils chef-hat coffee cup-soda beer wine martini pizza sandwich croissant cake donut cookie ice-cream-cone candy apple banana cherry grape citrus carrot egg-fried fish-symbol beef',
  'Science and tools':
    'atom dna microscope telescope flask-round test-tubes magnet thermometer radiation biohazard hammer wrench drill axe pickaxe shovel anvil nut bolt cog settings pocket-knife flashlight lightbulb construction traffic-cone hard-hat factory fuel fire-extinguisher forklift warehouse stethoscope syringe pill heart-pulse bandage hospital glasses binoculars graduation-cap school university',
  'Play and sport':
    'gamepad-2 joystick dices dice-5 sword swords crown trophy medal award target crosshair ghost skull bomb rocket ferris-wheel roller-coaster drama party-popper dumbbell volleyball dribbble goal bike footprints tent backpack anchor sailboat',
  'Places and travel':
    'earth map map-pin compass navigation route milestone car truck bus train-front tram-front plane ship tractor caravan luggage castle church mountain mountain-snow lighthouse parking-meter hotel tree-palm',
  'Nature and animals':
    'sun moon moon-star sunrise cloud-rain cloud-lightning cloud-sun snowflake rainbow umbrella wind tornado waves droplet droplets flame leaf sprout flower flower-2 clover shrub tree-pine tree-deciduous trees wheat cat dog rabbit squirrel bird fish turtle snail rat worm paw-print bone egg feather shell',
  'People and signs':
    'user users baby person-standing smile laugh frown angry hand hand-heart handshake hand-metal thumbs-up eye ear speech footprints cross gem puzzle key-round lock-keyhole vault check x plus asterisk hash at-sign link pin search filter eye-off life-buoy siren circle-alert triangle-alert info circle-help recycle refresh-cw repeat shuffle play pause zap-off accessibility spade club omega',
}

const dir = process.argv[2]
if (!dir) throw new Error('say where the unpacked lucide-static package is')
const tags = JSON.parse(fs.readFileSync(path.join(dir, 'tags.json'), 'utf8'))
const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
const r = (n) => String(Math.round(n * 1000) / 1000)

function ellipse(cx, cy, rx, ry) {
  return `M${r(cx - rx)} ${r(cy)}a${r(rx)} ${r(ry)} 0 1 0 ${r(2 * rx)} 0a${r(rx)} ${r(ry)} 0 1 0 ${r(-2 * rx)} 0`
}

/** One SVG shape as path data. */
function toPath(tag, a) {
  const n = (k) => Number(a[k] ?? 0)
  if (tag === 'path') return /^m/.test(a.d) ? 'M' + fixFirst(a.d) : a.d
  if (tag === 'circle') return ellipse(n('cx'), n('cy'), n('r'), n('r'))
  if (tag === 'ellipse') return ellipse(n('cx'), n('cy'), n('rx'), n('ry'))
  if (tag === 'line') return `M${a.x1} ${a.y1}L${a.x2} ${a.y2}`
  if (tag === 'polyline' || tag === 'polygon') return 'M' + a.points.trim().split(/[\s,]+/).join(' ') + (tag === 'polygon' ? 'z' : '')
  if (tag === 'rect') {
    const [x, y, w, h] = [n('x'), n('y'), n('width'), n('height')]
    const q = Math.min(Number(a.rx ?? a.ry ?? 0), w / 2, h / 2)
    if (!q) return `M${r(x)} ${r(y)}h${r(w)}v${r(h)}h${r(-w)}z`
    const arc = (dx, dy) => `a${r(q)} ${r(q)} 0 0 1 ${r(dx)} ${r(dy)}`
    return `M${r(x + q)} ${r(y)}h${r(w - 2 * q)}${arc(q, q)}v${r(h - 2 * q)}${arc(-q, q)}h${r(2 * q - w)}${arc(-q, -q)}v${r(2 * q - h)}${arc(q, -q)}z`
  }
  throw new Error(`no path for <${tag}>`)
}

/**
 * A path starting with a relative `m` starts at that point, but the pairs
 * after the first in it are relative lines; with a capital M they would turn
 * absolute, so they are given their own `l`.
 */
function fixFirst(d) {
  // "1.5.5" is two numbers, so a number is matched as one, not as a run.
  const m = /^m\s*(-?(?:\d+\.?\d*|\.\d+))[\s,]*(-?(?:\d+\.?\d*|\.\d+))\s*(.*)$/s.exec(d)
  if (!m) throw new Error(`cannot read ${d}`)
  return `${m[1]} ${m[2]}${/^[-\d.]/.test(m[3]) ? 'l' : ''}${m[3]}`
}

const seen = new Set()
const missing = []
const rows = []
for (const [group, names] of Object.entries(GROUPS)) {
  for (const id of names.split(' ')) {
    if (seen.has(id)) continue
    seen.add(id)
    const file = path.join(dir, 'icons', `${id}.svg`)
    if (!fs.existsSync(file)) {
      missing.push(id)
      continue
    }
    const svg = fs.readFileSync(file, 'utf8').replace(/<!--.*?-->/gs, '').replace(/<svg[^>]*>/s, '')
    const d = [...svg.matchAll(/<(\w+)\s([^>]*?)\/>/gs)].map((m) => toPath(m[1], attrs(m[2]))).join('')
    const label = id.replace(/-(\d+|xml)$/, '').replace(/-/g, ' ')
    rows.push({ id, label: label[0].toUpperCase() + label.slice(1), group, words: (tags[id] ?? []).join(' ').toLowerCase(), d })
  }
}
if (missing.length) console.log('not in this version of Lucide, left out:', missing.join(' '))

const licence = fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8').trim()
fs.writeFileSync(
  'src/shared/workspaceIconSet.ts',
  `/*! Icons from Lucide (https://lucide.dev)\n\n${licence}\n*/\n` +
    `// Written by tools/make-workspace-icons.mjs. Change the list there, not here.\n` +
    `import type { WorkspaceIcon } from './workspaceIcons'\n\n` +
    `export const ICON_SET: readonly WorkspaceIcon[] = [\n` +
    rows.map((x) => '  ' + JSON.stringify(x)).join(',\n') +
    `,\n]\n`
)
console.log(rows.length, 'icons')
