import { spawn } from "child_process"
import sharp from "sharp"
import { config } from "@/config"
import { getRatio } from "@/lib/combiner/ratio"
import { RandomPlacement } from "@/lib/combiner/placement"
import { getPositionsPredictable, getPositionsRandomized } from "@/lib/combiner/positions"

export interface RenderBoomerOptions {
  /** GIF, PNG or JPEG on disk, as returned by `extractImagePathName`. */
  basePath: string
  /** Overlay GIFs, each placed in its own corner. */
  overlayPaths: string[]
  /** Optional GIF drawn centered on top of everything else. */
  effectPath?: string
  /** `.boomerr` mode: jitter overlay positions inside their quadrant. */
  randomizePositions: boolean
}

export interface MediaInfo {
  width: number
  height: number
  frames: number
  durationMs: number
  hasAlpha: boolean
}

interface ProbedMedia {
  path: string
  info: MediaInfo
}

export interface PlannedLayer {
  path: string
  width: number
  height: number
  x: number
  y: number
}

export interface BoomerPlan {
  base: { path: string; width: number; height: number; animated: boolean; loops: boolean }
  /** Drawn in order: corner overlays first, then the effect. */
  layers: PlannedLayer[]
  fps: number
  durationSec: number
}

// ffmpeg's GIF demuxer replaces delays under 2cs with 10cs; mirror that so durations line up.
const GIF_MIN_DELAY_MS = 20
const GIF_DEFAULT_DELAY_MS = 100
// The loop filter caches up to this many frames and loops whatever it has at EOF.
const LOOP_FILTER_MAX_FRAMES = 32_767

export class OutputTooLargeError extends Error {
  constructor() {
    super("Rendered GIF is too large")
  }
}

/** Reads dimensions, frame count, total duration and transparency without decoding pixels. */
export async function probeMedia(filePath: string): Promise<MediaInfo> {
  const meta = await sharp(filePath).metadata()
  const width = meta.width
  const height = meta.pageHeight ?? meta.height
  if (!width || !height) {
    throw new Error(`Could not read the dimensions of ${filePath}`)
  }

  const frames = meta.pages ?? 1
  let durationMs = 0
  if (frames > 1) {
    for (let i = 0; i < frames; i++) {
      const delay = meta.delay?.[i] ?? GIF_DEFAULT_DELAY_MS
      durationMs += delay < GIF_MIN_DELAY_MS ? GIF_DEFAULT_DELAY_MS : delay
    }
  }

  return { width, height, frames, durationMs, hasAlpha: meta.hasAlpha ?? false }
}

// Asset GIFs never change once downloaded, so their probe results are reused across commands.
const assetInfoCache = new Map<string, Promise<MediaInfo>>()

function probeAsset(filePath: string): Promise<MediaInfo> {
  const cached = assetInfoCache.get(filePath)
  if (cached) {
    return cached
  }

  const probe = probeMedia(filePath)
  probe.catch(() => assetInfoCache.delete(filePath))
  assetInfoCache.set(filePath, probe)
  return probe
}

function fitToPixels(width: number, height: number, maxPixels: number) {
  const pixels = width * height
  if (pixels <= maxPixels) {
    return { width, height }
  }

  const scale = Math.sqrt(maxPixels / pixels)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/**
 * Decides output size, frame rate, duration and every layer's size and position.
 * Pure apart from `Math.random` (placement), so it can be tested without ffmpeg.
 */
export function planBoomer(input: {
  base: ProbedMedia
  overlays: ProbedMedia[]
  effect?: ProbedMedia
  randomizePositions: boolean
  maxPixels?: number
}): BoomerPlan {
  const { base, overlays, effect, randomizePositions } = input
  const baseSize = fitToPixels(base.info.width, base.info.height, input.maxPixels ?? config.boomerMaxPixels)

  const everything = effect ? [base, ...overlays, effect] : [base, ...overlays]
  const animated = everything.filter((media) => media.info.frames > 1)

  // Run at the rate of the fastest animation (capped) so no input gets visibly decimated.
  let fps: number = config.boomerMaxFps
  if (animated.length > 0) {
    const fastestFrameMs = Math.min(...animated.map((media) => media.info.durationMs / media.info.frames))
    fps = Math.min(config.boomerMaxFps, Math.round((1000 / fastestFrameMs) * 1000) / 1000)
  }

  // Play the longest animation once; shorter ones loop. A fully static result is a single frame.
  const longestMs = Math.max(...everything.map((media) => media.info.durationMs))
  const durationMs = Math.max(Math.min(longestMs, config.boomerMaxDurationMs), 1000 / fps)

  const placements = new RandomPlacement()
  const layers: PlannedLayer[] = overlays.map((overlay) => {
    const ratio = overlay.info.hasAlpha ? config.defaultOverlayRatio : config.nonTransparentOverlayRatio
    return placeLayer(overlay, baseSize, ratio, (size) => {
      const options = { base: baseSize, overlay: size, placement: placements.get() }
      return randomizePositions ? getPositionsRandomized(options) : getPositionsPredictable(options)
    })
  })

  if (effect) {
    const ratio = effect.info.hasAlpha ? config.effectOverlayRatio : config.nonTransparentOverlayRatio
    layers.push(placeLayer(effect, baseSize, ratio, (size) =>
      getPositionsPredictable({ base: baseSize, overlay: size, placement: "center" })))
  }

  const baseAnimated = base.info.frames > 1
  return {
    base: {
      path: base.path,
      ...baseSize,
      animated: baseAnimated,
      loops: baseAnimated && base.info.durationMs < durationMs,
    },
    layers,
    fps,
    durationSec: durationMs / 1000,
  }
}

function placeLayer(
  media: ProbedMedia,
  baseSize: { width: number; height: number },
  ratio: number,
  position: (size: { width: number; height: number }) => { x: number; y: number },
): PlannedLayer {
  const scale = getRatio({ baseElem: baseSize, overlayElem: media.info, ratio })
  const size = {
    width: Math.max(1, Math.floor(media.info.width * scale)),
    height: Math.max(1, Math.floor(media.info.height * scale)),
  }
  const { x, y } = position(size)
  return { path: media.path, ...size, x: Math.round(x), y: Math.round(y) }
}

/**
 * Builds a single ffmpeg invocation that renders the whole plan and writes the GIF to stdout.
 *
 * Every input is decoded once and scaled once; looping happens on the scaled frames.
 * The stream is trimmed inside the graph *before* palettegen: palettegen only emits on EOF and
 * paletteuse buffers every frame until then, so an untrimmed (infinitely looping) graph would
 * grow without bound. Do not move the trim to an output option like `-t`.
 */
export function boomerArgs(plan: BoomerPlan): string[] {
  const { base, layers, fps, durationSec } = plan
  const loop = `loop=loop=-1:size=${LOOP_FILTER_MAX_FRAMES}`

  const baseChain = base.animated
    ? `[0:v]scale=${base.width}:${base.height},fps=${fps}${base.loops ? `,${loop}` : ""}`
    : `[0:v]scale=${base.width}:${base.height},loop=loop=-1:size=1,fps=${fps}`

  const filters = [`${baseChain}[b]`]
  let previous = "[b]"
  for (const [i, layer] of layers.entries()) {
    filters.push(`[${i + 1}:v]scale=${layer.width}:${layer.height},${loop}[l${i}]`)
    // format=rgb: blend in packed RGBA. The yuv420 default smears thin pixel-art edges, and
    // RGBA is what both the GIF decoder and palettegen work in, so it also skips conversions.
    filters.push(`${previous}[l${i}]overlay=x=${layer.x}:y=${layer.y}:format=rgb[v${i}]`)
    previous = `[v${i}]`
  }

  filters.push(
    `${previous}trim=duration=${durationSec},split[pa][pb]`,
    `[pa]palettegen[pal]`,
    `[pb][pal]paletteuse=dither=${config.boomerDither}:diff_mode=rectangle`,
  )

  return [
    "-v", "error",
    "-nostdin",
    // Dimensions come from unrotated metadata; keep ffmpeg from rotating JPEGs behind our back.
    "-noautorotate",
    "-i", base.path,
    ...layers.flatMap((layer) => ["-i", layer.path]),
    "-filter_complex", filters.join(";"),
    "-loop", String(config.gifLoopCount),
    "-f", "gif",
    "pipe:1",
  ]
}

function runFfmpeg(args: string[], timeoutMs: number, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] })
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ""
    let failure: Error | undefined

    const fail = (error: Error) => {
      if (!failure) {
        failure = error
        child.kill("SIGKILL")
      }
    }

    const timer = setTimeout(() => fail(new Error("Command ran for too long")), timeoutMs)

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        fail(new OutputTooLargeError())
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (failure) {
        reject(failure)
      } else if (code === 0) {
        resolve(Buffer.concat(chunks, size))
      } else {
        reject(new Error(`ffmpeg failed (${code}): ${stderr}`))
      }
    })
  })
}

/**
 * Composites the overlays (and optional effect) onto the base in one ffmpeg pass and
 * returns the looping GIF. If the result would exceed Discord's upload limit, it is
 * rendered once more at a quarter of the pixels.
 */
export async function renderBoomer(opts: RenderBoomerOptions): Promise<Buffer> {
  const { basePath, overlayPaths, effectPath, randomizePositions } = opts

  const [baseInfo, overlayInfos, effectInfo] = await Promise.all([
    probeMedia(basePath),
    Promise.all(overlayPaths.map((overlayPath) => probeAsset(overlayPath))),
    effectPath ? probeAsset(effectPath) : undefined,
  ])

  const render = (maxPixels: number) => {
    const plan = planBoomer({
      base: { path: basePath, info: baseInfo },
      overlays: overlayPaths.map((overlayPath, i) => ({ path: overlayPath, info: overlayInfos[i]! })),
      effect: effectPath && effectInfo ? { path: effectPath, info: effectInfo } : undefined,
      randomizePositions,
      maxPixels,
    })
    return runFfmpeg(boomerArgs(plan), config.boomerRenderTimeoutMs, config.boomerMaxOutputBytes)
  }

  try {
    return await render(config.boomerMaxPixels)
  } catch (error) {
    if (error instanceof OutputTooLargeError) {
      return await render(config.boomerMaxPixels / 4)
    }
    throw error
  }
}
