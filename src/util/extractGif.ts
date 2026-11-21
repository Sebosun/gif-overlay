import type { Message, OmitPartialGroupDMChannel } from "discord.js"
import { getAttachementUrl } from "./getUrl"
import fs from "fs/promises"
import { Gif, GifUtil } from "gifwrap"
import sharp from "sharp"
import { videoToGif } from "./mp4ToGif"
import { getStorageLocation } from "@/lib/files/useLocation"
import { cleanupFiles } from "@/lib/files/cleanupFiles"
import path from "path"
import type { FlatCatch, FlatPromise } from "@/types/Common"
import { config } from "@/config"

const EXTRACT_GIF_ERRORS = {
  noURL: "Couldn't find url",
  fetchError: "Error fetching the url",
  tooLarge: "File is too big",
  unsupported: "File type is not supported, my jigga.",
} as const

type MediaFormat = "gif" | "png" | "jpg" | "webp" | "video"

/**
 * Detects the media type from the file's bytes. URL extensions are unreliable on Discord:
 * proxy URLs, uppercase extensions, missing extensions and MP4s served for "GIFs" are all common.
 */
export function sniffFormat(buf: Buffer): MediaFormat | undefined {
  const ascii = (start: number, end: number) => buf.toString("latin1", start, end)

  if (ascii(0, 4) === "GIF8") return "gif"
  if (buf[0] === 0x89 && ascii(1, 4) === "PNG") return "png"
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return "jpg"
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp"
  // MP4/MOV: "ftyp" box at offset 4. WebM/MKV: EBML magic.
  if (ascii(4, 8) === "ftyp") return "video"
  if (buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) return "video"
  return undefined
}

async function fetchMedia(url: string): FlatPromise<Buffer> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { "User-Agent": config.httpUserAgent },
      signal: AbortSignal.timeout(config.mediaFetchTimeoutMs),
    })
  } catch {
    return [new Error(EXTRACT_GIF_ERRORS.fetchError), undefined]
  }

  if (!response.ok) {
    return [new Error(`${EXTRACT_GIF_ERRORS.fetchError} (${response.status})`), undefined]
  }

  const declaredSize = Number(response.headers.get("content-length") ?? 0)
  if (declaredSize > config.maxMediaBytes) {
    return [new Error(EXTRACT_GIF_ERRORS.tooLarge), undefined]
  }

  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > config.maxMediaBytes) {
    return [new Error(EXTRACT_GIF_ERRORS.tooLarge), undefined]
  }

  return [undefined, buffer]
}

/**
 * Downloads media and normalizes it to a file the image pipelines can read:
 * videos and animated WebP become GIFs, static WebP becomes PNG, GIF/PNG/JPEG are kept.
 *
 * @returns Path of the stored file, named `<id>.<gif|png|jpg>`.
 */
async function downloadMedia(url: string, id: string): FlatPromise<string> {
  const [fetchErr, buffer] = await fetchMedia(url)
  if (fetchErr) {
    return [fetchErr, undefined]
  }

  const format = sniffFormat(buffer)
  if (!format) {
    return [new Error(EXTRACT_GIF_ERRORS.unsupported), undefined]
  }

  const base = path.join(getStorageLocation(), id)

  if (format === "video") {
    const rawPath = `${base}.video`
    await fs.writeFile(rawPath, buffer)
    try {
      await videoToGif(rawPath, `${base}.gif`)
    } finally {
      await cleanupFiles(rawPath)
    }
    return [undefined, `${base}.gif`]
  }

  if (format === "webp") {
    const { pages } = await sharp(buffer).metadata()
    const animated = (pages ?? 1) > 1
    const outPath = `${base}.${animated ? "gif" : "png"}`
    const image = sharp(buffer, { animated })
    await (animated ? image.gif() : image.png()).toFile(outPath)
    return [undefined, outPath]
  }

  const outPath = `${base}.${format}`
  await fs.writeFile(outPath, buffer)
  return [undefined, outPath]
}

/**
 * Reads a GIF with gifwrap, re-encoding it through ffmpeg first if gifwrap rejects it
 * (gifwrap is strict about malformed or unusual GIFs that browsers display fine).
 */
async function readGif(gifPath: string): Promise<Gif> {
  try {
    return await GifUtil.read(gifPath)
  } catch {
    const normalized = gifPath.replace(/\.gif$/, "--normalized.gif")
    try {
      await videoToGif(gifPath, normalized)
      return await GifUtil.read(normalized)
    } finally {
      await cleanupFiles(normalized)
    }
  }
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e))
}

/**
 * Downloads the media for a command message and returns the path of the stored file
 * (GIF, PNG or JPEG). The caller is responsible for cleaning it up.
 */
export async function extractImagePathName(message: OmitPartialGroupDMChannel<Message<boolean>>): Promise<FlatCatch<string>> {
  const url = await getAttachementUrl(message)
  if (!url) {
    return [new Error(EXTRACT_GIF_ERRORS.noURL), undefined]
  }

  try {
    return await downloadMedia(url, message.id)
  } catch (e) {
    return [toError(e), undefined]
  }
}

/**
 * Downloads the media for a command message and loads it: animated media as a `Gif`,
 * still images as a `Buffer`. Temporary files are removed.
 */
export async function extractImage(message: OmitPartialGroupDMChannel<Message<boolean>>): Promise<FlatCatch<Buffer | Gif>> {
  const [err, filePath] = await extractImagePathName(message)
  if (err) {
    return [err, undefined]
  }

  try {
    if (filePath.endsWith(".gif")) {
      return [undefined, await readGif(filePath)]
    }
    return [undefined, await fs.readFile(filePath)]
  } catch (e) {
    return [toError(e), undefined]
  } finally {
    await cleanupFiles(filePath)
  }
}
