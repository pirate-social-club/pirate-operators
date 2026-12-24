// The viewers' side of the proxy. Each piece of a Live is read from Bee once for
// everybody who asks in the same minute, and all viewers share one rate.
// A piece is named by the hash of its content, so a kept one is never out of date.
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'

const maxPiece = 16 * 1024 * 1024
const slice = 64 * 1024
const wire = 0.95 // What TLS, TCP and IP leave of a line for the picture itself.

export const PICTURE = 150_000 // Bytes a second of one viewer: 1.1 Mbit/s of picture and 96 kbit/s of sound.

/** So many fetches at once that each still gets the rate of the picture. */
export const viewerPlaces = mbit => mbit === undefined ? 512
  : Math.max(1, Math.min(512, Math.floor(viewerRate(mbit) / PICTURE)))
const viewerRate = mbit => mbit * 125_000 * wire

export const refusal = status => Object.assign(Error('viewer_refused'), { status })

/** Everybody's slices wait in one queue, so viewers share the rate evenly. */
export function pacer(mbit) {
  if (mbit === undefined) return async () => {}
  const perMs = viewerRate(mbit) / 1000
  let free = 0
  return async (bytes, signal) => {
    const now = performance.now()
    free = Math.max(free, now - 50) + bytes / perMs
    if (free > now) await sleep(free - now, undefined, { signal })
  }
}

/** `fetchPiece(url, signal)` answers with Bee's response. */
export function pieceStore(fetchPiece, { budget = 64 * 1024 * 1024, keepMs = 60_000, fetches = 48 } = {}) {
  const pieces = new Map() // By URL, the longest unused first.
  let held = 0 // Bytes of all pieces, complete or not. Never more than the budget.
  let fetching = 0

  function drop(url, piece) {
    if (pieces.get(url) === piece) pieces.delete(url)
    clearTimeout(piece.timer)
    held -= piece.size
    piece.size = 0
    piece.body = undefined // Out of the count means out of memory, whoever still knows the piece.
  }
  function grow(piece, bytes) {
    if (piece.size + bytes > maxPiece) throw refusal(502)
    for (const [url, old] of pieces) {
      if (held + bytes <= budget) break
      if (old.body && !old.readers) drop(url, old)
    }
    if (held + bytes > budget) throw refusal(503)
    piece.size += bytes
    held += bytes
  }

  async function load(url, piece) {
    // Nobody's leaving ends it: the next one to ask is already waiting for it.
    const signal = AbortSignal.timeout(19000)
    let reply
    try {
      reply = await fetchPiece(url, signal)
      const { statusCode: status, headers: h } = reply
      if (status !== 200) throw refusal([400, 401, 403, 404, 409, 413, 503].includes(status) ? status : status === 429 ? 503 : 502)
      const length = h['content-length'] === undefined ? undefined : Number(h['content-length'])
      if ((h['content-encoding'] ?? 'identity') !== 'identity' || reply.headersDistinct['content-type']?.length !== 1 ||
          !/^video\/mp4(?:;|$)/i.test(h['content-type']) ||
          (length !== undefined && (!Number.isSafeInteger(length) || length > maxPiece))) throw refusal(502)
      // Straight into its place when Bee names the size, so no piece is in memory twice.
      const parts = []
      let body, at = 0
      if (length !== undefined) {
        grow(piece, length)
        body = Buffer.allocUnsafeSlow(length)
      }
      for await (const part of reply) {
        if (body) {
          if (at + part.length > length) throw refusal(502)
          part.copy(body, at)
        } else {
          grow(piece, part.length)
          parts.push(part)
        }
        at += part.length
      }
      if (at !== piece.size) throw refusal(502)
      piece.etag = h.etag
      piece.body = body ?? Buffer.concat(parts)
      piece.timer = setTimeout(() => {
        piece.old = true
        if (!piece.readers && piece.size) drop(url, piece)
      }, keepMs)
      piece.timer.unref()
    } catch (error) {
      drop(url, piece)
      throw error.status ? error : refusal(signal.aborted ? 504 : 502)
    } finally {
      reply?.destroy()
      fetching--
    }
  }

  function release(url, piece) {
    piece.readers--
    if (piece.old && !piece.readers && piece.size) drop(url, piece)
  }

  /** Hand the whole piece to `use`. It stays in memory for as long as that takes. */
  return async function withPiece(url, signal, use) {
    signal.throwIfAborted()
    let piece = pieces.get(url)
    if (piece) pieces.delete(url)
    else {
      if (fetching >= fetches) throw refusal(503)
      fetching++
      piece = { size: 0, readers: 0 }
      piece.ready = load(url, piece)
    }
    pieces.set(url, piece)
    piece.readers++
    try {
      const left = new Promise((_, fail) => signal.addEventListener('abort', () => fail(signal.reason), { once: true }))
      await Promise.race([piece.ready, left])
      await use(piece)
    } finally {
      release(url, piece)
    }
  }
}

/** Answer one viewer, whole or in the one range that was asked for. */
export async function sendPiece(piece, res, { range, head, pace, signal }) {
  const { body, etag } = piece, size = body.length
  const out = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', ...(etag ? { etag } : {}) }
  let start = 0, end = size
  if (range) {
    start = range.first ?? Math.max(0, size - range.last)
    end = range.first === null || range.last === null ? size : Math.min(size, range.last + 1)
    if (start >= size) {
      res.setHeader('Content-Range', `bytes */${size}`)
      throw refusal(416)
    }
    out['content-range'] = `bytes ${start}-${end - 1}/${size}`
  }
  out['content-length'] = String(end - start)
  res.writeHead(range ? 206 : 200, out)
  if (head) return res.end()
  for (let at = start; at < end; at += slice) {
    const part = body.subarray(at, Math.min(end, at + slice))
    await pace(part.length, signal)
    if (!res.write(part)) await once(res, 'drain', { signal })
  }
  // The place is free only once the viewer has everything.
  const finished = once(res, 'finish', { signal })
  res.end()
  await finished
}
