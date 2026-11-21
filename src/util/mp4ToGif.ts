import { config } from "@/config"
import { execWithTimeout } from "./execWithTimeout"

/**
 * Converts any ffmpeg-readable animation (MP4, WebM, MOV, or a GIF gifwrap cannot parse)
 * into a palette-optimized GIF.
 *
 * Discord stores GIF-picker media as MP4 videos, so this is how Tenor/Giphy GIFs are made usable.
 */
export async function videoToGif(inputPath: string, outputPath: string): Promise<void> {
  const fps = config.mp4ToGifFps
  const width = config.mp4ToGifScaleWidth

  await execWithTimeout("ffmpeg", [
    "-v", "error",
    "-y",
    "-t", String(config.mp4ToGifMaxSeconds),
    "-i", inputPath,
    "-filter_complex", `fps=${fps},scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer`,
    "-loop", String(config.gifLoopCount),
    outputPath,
  ])
}
