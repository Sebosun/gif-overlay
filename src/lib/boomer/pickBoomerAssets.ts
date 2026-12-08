import fs from "fs/promises"
import path from "path"
import { getAssetsDir } from "@/lib/files/useLocation"
import { config } from "@/config"

export interface BoomerAssets {
  overlayPaths: string[]
  effectPath?: string
}

interface AssetFolder {
  folder: string
  gifs: string[]
}

function randomItem<T>(items: T[]): T | undefined {
  return items[Math.floor(Math.random() * items.length)]
}

async function listGifFolders(): Promise<AssetFolder[]> {
  const dir = getAssetsDir()
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name))

  const listed = await Promise.all(
    folders.map(async (folder) => {
      const files = await fs.readdir(folder)
      return { folder, gifs: files.filter((file) => file.endsWith(".gif")) }
    }),
  )

  // Empty folders are skipped up front so every pick yields an overlay.
  return listed.filter((entry) => entry.gifs.length > 0)
}

/**
 * Picks one random GIF from each of up to `config.boomerOverlayCount` distinct asset folders,
 * and, with a 1 in `config.boomerifyEffectChanceMax` chance, one extra GIF from any asset folder
 * to use as a full-image effect.
 */
export async function pickBoomerAssets(): Promise<BoomerAssets> {
  const folders = await listGifFolders()
  if (folders.length === 0) {
    throw new Error("No asset folders with GIFs found")
  }

  const remaining = [...folders]
  const overlayPaths: string[] = []
  while (overlayPaths.length < config.boomerOverlayCount && remaining.length > 0) {
    const [picked] = remaining.splice(Math.floor(Math.random() * remaining.length), 1)
    const gif = picked && randomItem(picked.gifs)
    if (picked && gif) {
      overlayPaths.push(path.join(picked.folder, gif))
    }
  }

  const addEffect = Math.floor(Math.random() * config.boomerifyEffectChanceMax) === 1
  if (!addEffect) {
    return { overlayPaths }
  }

  const effectFolder = randomItem(folders)
  const effectGif = effectFolder && randomItem(effectFolder.gifs)
  return {
    overlayPaths,
    effectPath: effectFolder && effectGif ? path.join(effectFolder.folder, effectGif) : undefined,
  }
}
