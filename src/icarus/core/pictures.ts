/**
 * The little picture handling a click by point needs: reading and writing PNG
 * (8 bit, no interlacing, which is what screenshots are), covering parts, and
 * telling whether a window still looks like the picture the agent chose from.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import type { Picture } from './types.js'

export interface Pixels {
  width: number
  height: number
  channels: number
  data: Buffer
}

export interface Rect { x: number; y: number; w: number; h: number }

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }
const MOST_PIXELS = 64_000_000

/** Null for anything that is not a plain 8-bit PNG. */
export function decodePng(png: Buffer): Pixels | null {
  if (png.length < 45 || !png.subarray(0, 8).equals(SIGNATURE)) return null
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const channels = CHANNELS[png[25]!]
  if (png[24] !== 8 || png[28] !== 0 || !channels || !width || !height || width * height > MOST_PIXELS) return null
  const parts: Buffer[] = []
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at)
    const type = png.toString('latin1', at + 4, at + 8)
    if (type === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + length))
    if (type === 'IEND') break
    at += 12 + length
  }
  const stride = width * channels
  let raw: Buffer
  try { raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * height }) } catch { return null }
  if (raw.length !== (stride + 1) * height) return null

  const data = Buffer.allocUnsafe(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!
    const from = y * (stride + 1) + 1
    const to = y * stride
    raw.copy(data, to, from, from + stride)
    if (filter === 0) continue
    if (filter > 4) return null
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? data[to + i - channels]! : 0
      const up = y ? data[to + i - stride]! : 0
      let add: number
      if (filter === 1) add = left
      else if (filter === 2) add = up
      else if (filter === 3) add = (left + up) >> 1
      else {
        const corner = y && i >= channels ? data[to + i - stride - channels]! : 0
        const guess = left + up - corner
        const a = Math.abs(guess - left)
        const b = Math.abs(guess - up)
        const c = Math.abs(guess - corner)
        add = a <= b && a <= c ? left : b <= c ? up : corner
      }
      data[to + i] = (data[to + i]! + add) & 255
    }
  }
  return { width, height, channels, data }
}

export function encodePng({ width, height, channels, data }: Pixels): Buffer {
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  const chunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length, 0)
    out.write(type, 4, 'latin1')
    body.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = Number(Object.keys(CHANNELS).find(type => CHANNELS[Number(type)] === channels))
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 4 })), chunk('IEND', Buffer.alloc(0))])
}

/** Paints the rectangles black. */
export function cover(pixels: Pixels, rects: Rect[]): void {
  const { width, height, channels, data } = pixels
  const alpha = channels === 2 || channels === 4
  for (const rect of rects) {
    const x1 = Math.max(0, Math.floor(rect.x))
    const x2 = Math.min(width, Math.ceil(rect.x + rect.w))
    for (let y = Math.max(0, Math.floor(rect.y)); y < Math.min(height, Math.ceil(rect.y + rect.h)); y += 1) {
      for (let x = x1; x < x2; x += 1) {
        const at = (y * width + x) * channels
        data.fill(0, at, at + channels)
        if (alpha) data[at + channels - 1] = 255
      }
    }
  }
}

/** How many pixels differ visibly: within `radius` of the point, and in all. */
export function differences(a: Pixels, b: Pixels, point: { x: number; y: number }, radius: number): { near: number; total: number } {
  let near = 0
  let total = 0
  const { width, height, channels } = a
  const stride = width * channels
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    // Most rows are the same, and comparing them whole is far quicker.
    if (a.data.compare(b.data, row, row + stride, row, row + stride) === 0) continue
    for (let x = 0; x < width; x += 1) {
      const at = row + x * channels
      for (let c = 0; c < channels; c += 1) {
        if (Math.abs(a.data[at + c]! - b.data[at + c]!) > 24) {
          total += 1
          if (Math.abs(x - point.x) <= radius && Math.abs(y - point.y) <= radius) near += 1
          break
        }
      }
    }
  }
  return { near, total }
}

const bytes = (picture: Picture): Buffer => Buffer.from(picture.data, 'base64')

/**
 * Whether the window still shows what the agent saw around the point it chose
 * and, but for a blinking caret, everywhere else. A window that redraws by
 * itself, or that our own earlier steps changed (`loose`), may differ further
 * away, never at the point.
 */
export async function stillShows(seen: Picture, take: () => Promise<Picture>, point: { x: number; y: number }, loose = false): Promise<boolean> {
  const before = decodePng(bytes(seen))
  const scale = seen.scale ?? 1
  const radius = Math.round(16 * scale)
  const caret = Math.round(64 * scale * scale)
  let last: Pixels | null = null
  for (const pause of [0, 550, 250]) {
    if (pause) await sleep(pause)
    const picture = await take()
    if (picture.width !== seen.width || picture.height !== seen.height) return false
    if (picture.data === seen.data) return true
    const now = decodePng(bytes(picture))
    // A picture that cannot be read can only be trusted when it is exactly the same.
    if (!before || !now || now.channels !== before.channels) continue
    const { near, total } = differences(before, now, point, radius)
    const some = total <= before.width * before.height * 0.1
    if (near === 0 && (total <= caret || (loose && some))) return true
    if (near === 0 && some && last && differences(last, now, point, radius).total > 0) return true
    last = now
  }
  return false
}
