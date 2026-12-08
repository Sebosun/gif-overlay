import type { Client, Message, OmitPartialGroupDMChannel } from "discord.js"
import type pino from "pino"
import { extractImagePathName } from "@/util/extractGif"
import { pickBoomerAssets } from "@/lib/boomer/pickBoomerAssets"
import { renderBoomer } from "@/lib/boomer/renderBoomer"
import { cleanupFiles } from "@/lib/files/cleanupFiles"
import { config } from "@/config"

const RANDOM_TRIGGERS = new Set([".boomerr", ".bomerr"])

export async function boomerify(message: OmitPartialGroupDMChannel<Message<boolean>>, _: Client<boolean>, logger: pino.Logger): Promise<void> {
  const isRandom = RANDOM_TRIGGERS.has(message.content.trim().split(/\s/)[0] ?? "")

  // Typing is cosmetic: never await it, or every call adds a Discord round trip to the reply.
  const showTyping = () => {
    message.channel.sendTyping().catch((err: unknown) => logger.debug({ err }, "sendTyping failed"))
  }
  showTyping()
  const interval = setInterval(showTyping, config.typingIndicatorIntervalMs)

  let basePath: string | undefined
  try {
    let start = performance.now()
    const [err, downloaded] = await extractImagePathName(message)
    if (err) {
      logger.error({ err }, "Failed to extract image")
      await message.reply("This aint if chef, I'm too weak for this one. " + err.message)
      return
    }
    basePath = downloaded
    logger.info({ duration: performance.now() - start }, "Extracting media")

    start = performance.now()
    const assets = await pickBoomerAssets()
    const result = await renderBoomer({ basePath, ...assets, randomizePositions: isRandom })
    logger.info({ duration: performance.now() - start, bytes: result.length, effect: Boolean(assets.effectPath) }, "Rendering boomer")

    await message.channel.send({
      files: [{ attachment: result, name: "boomer.gif" }],
    })
  } catch (e) {
    logger.error({ err: e }, "Command failed")
    await message.reply("This aint if chef, I'm too weak for this one.")
  } finally {
    clearInterval(interval)
    if (basePath) {
      await cleanupFiles(basePath)
    }
  }
}
