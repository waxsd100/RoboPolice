const zenoh = require('../../miscellaneous/zenoh')

// Lazy-loaded so libvips (~18 MiB idle RSS + large native spikes) is never loaded into the Node.js
// pod when the Rust worker handles image processing.
let sharpModule = null
function getSharp () {
  if (!sharpModule) sharpModule = require('sharp')
  return sharpModule
}

// Sizes Discord shows these images at. An event cover is a 2.5:1 banner; a forum post's first
// image is shown as a 16:9 thumbnail.
const SIZES = {
  eventCover: { width: 800, height: 320 },
  forumImage: { width: 1280, height: 720 }
}

// Refuse decompression bombs: a small file that expands to a huge pixel count.
const MAX_INPUT_PIXELS = 40 * 1000 * 1000

// How far the source's shape may be from the target's before cropping would cut away too much:
// at 1.6x a portrait poster fitted into a banner loses well over half of itself.
const MAX_CROP_STRETCH = 1.6

// Cap combined raw input bytes sent in one contact-sheet RPC so huge multi-image payloads fall back
// cleanly rather than allocating oversized base64 JSON envelopes.
const MAX_CONTACT_WORKER_BYTES = 12 * 1024 * 1024
const MAX_CONTACT_WORKER_IMAGES = 8

function isBytes (value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array
}

async function queryImageWorker (payload) {
  if (!zenoh.isWorkerEnabled()) return null
  const resp = await zenoh.queryWorker('robopolice/worker/image/process', payload)
  if (!resp || typeof resp !== 'object') return null
  if (resp.errorCode === 'invalid_image') {
    throw new Error(resp.error || 'Invalid image')
  }
  if (resp.error) return null
  return resp
}

function load (buffer) {
  return getSharp()(buffer, { limitInputPixels: MAX_INPUT_PIXELS, animated: false }).rotate() // apply EXIF orientation
}

function toJpeg (image) {
  return image.flatten({ background: '#ffffff' }).jpeg({ quality: 85, mozjpeg: true }).toBuffer()
}

// Crops to `size`, keeping the part sharp's attention strategy finds most interesting (faces,
// saturated and high-contrast areas) rather than blindly the center. Natural for photos; cuts
// the text off posters whose shape is far from the target's.
async function cropTo (buffer, size) {
  if (isBytes(buffer) && size?.width && size?.height) {
    const resp = await queryImageWorker({
      op: 'crop',
      imageBase64: Buffer.from(buffer).toString('base64'),
      width: size.width,
      height: size.height
    })
    if (typeof resp?.imageBase64 === 'string') return Buffer.from(resp.imageBase64, 'base64')
  }
  const sharp = getSharp()
  return toJpeg(load(buffer).resize({ ...size, fit: 'cover', position: sharp.strategy.attention }))
}

// Shows the whole image, centered, over a blurred and darkened copy of itself that fills the rest
// of the frame: nothing is cut, which suits posters and flyers.
async function fitWithBlur (buffer, size) {
  if (isBytes(buffer) && size?.width && size?.height) {
    const resp = await queryImageWorker({
      op: 'fit_blur',
      imageBase64: Buffer.from(buffer).toString('base64'),
      width: size.width,
      height: size.height
    })
    if (typeof resp?.imageBase64 === 'string') return Buffer.from(resp.imageBase64, 'base64')
  }
  const sharp = getSharp()
  const input = await load(buffer).toBuffer()
  const background = await sharp(input)
    .resize({ ...size, fit: 'cover' })
    .blur(24)
    .modulate({ brightness: 0.7 })
    .toBuffer()
  const foreground = await sharp(input).resize({ ...size, fit: 'inside', withoutEnlargement: false }).toBuffer()
  return toJpeg(sharp(background).composite([{ input: foreground, gravity: 'center' }]))
}

// Cropping for images close to the target's shape, the whole picture for anything else.
async function defaultMode (buffer, size) {
  if (isBytes(buffer) && size?.width && size?.height) {
    const resp = await queryImageWorker({
      op: 'default_mode',
      imageBase64: Buffer.from(buffer).toString('base64'),
      width: size.width,
      height: size.height
    })
    if (resp?.mode === 'fit' || resp?.mode === 'crop') return resp.mode
  }
  const sharp = getSharp()
  const meta = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()
  // metadata() reports the stored size; EXIF orientations 5-8 are displayed rotated by 90°.
  const [width, height] = meta.orientation >= 5 ? [meta.height, meta.width] : [meta.width, meta.height]
  const ratio = (width / height) / (size.width / size.height)
  return Math.max(ratio, 1 / ratio) > MAX_CROP_STRETCH ? 'fit' : 'crop'
}

// A reasonably small JPEG of the whole image, to send to the image model as a reference.
async function forReference (buffer) {
  if (isBytes(buffer)) {
    const resp = await queryImageWorker({
      op: 'for_reference',
      imageBase64: Buffer.from(buffer).toString('base64')
    })
    if (typeof resp?.imageBase64 === 'string') return Buffer.from(resp.imageBase64, 'base64')
  }
  return toJpeg(load(buffer).resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }))
}

// Image candidates side by side, two per row in reading order (1 top left, 2 top right, 3 and 4
// below), so the requester can compare them. The selected one gets a yellow frame. No digits are
// drawn: the container may have no fonts, and the order is stated in text next to the sheet.
const TILE = { width: 400, height: 225 }
const FRAME = 6
async function contactSheet (buffers, selected) {
  if (Array.isArray(buffers) && buffers.length > 0 && buffers.length <= MAX_CONTACT_WORKER_IMAGES && buffers.every(isBytes)) {
    const totalBytes = buffers.reduce((sum, b) => sum + b.length, 0)
    if (totalBytes <= MAX_CONTACT_WORKER_BYTES) {
      const resp = await queryImageWorker({
        op: 'contact_sheet',
        imagesBase64: buffers.map(b => Buffer.from(b).toString('base64')),
        selected: Number.isInteger(selected) ? selected : -1
      })
      if (typeof resp?.imageBase64 === 'string') return Buffer.from(resp.imageBase64, 'base64')
    }
  }
  const sharp = getSharp()
  const tiles = await Promise.all(buffers.map(async (buffer, i) => {
    const inner = await fitWithBlur(buffer, { width: TILE.width - FRAME * 2, height: TILE.height - FRAME * 2 })
    return sharp(inner)
      .extend({ top: FRAME, bottom: FRAME, left: FRAME, right: FRAME, background: i === selected ? '#ffcc00' : '#202225' })
      .toBuffer()
  }))
  const columns = Math.min(buffers.length, 2)
  const rows = Math.ceil(buffers.length / 2)
  return toJpeg(sharp({ create: { width: TILE.width * columns, height: TILE.height * rows, channels: 3, background: '#202225' } })
    .composite(tiles.map((input, i) => ({ input, left: (i % 2) * TILE.width, top: Math.floor(i / 2) * TILE.height }))))
}

module.exports = { cropTo, fitWithBlur, defaultMode, forReference, contactSheet, SIZES }
