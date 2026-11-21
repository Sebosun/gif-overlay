import { setTimeout as sleep } from "timers/promises"
import { ComponentType, EmbedType, StickerFormatType, type Attachment, type Embed, type Message } from "discord.js"
import { config } from "@/config"

const URL_PATTERN = /https?:\/\/[^\s<>]+/
const MEDIA_EXTENSION = /\.(gif|png|jpe?g|webp|mp4|webm|mov)$/i

function isMediaAttachment(attachment: Attachment): boolean {
  if (attachment.contentType) {
    return attachment.contentType.startsWith("image/") || attachment.contentType.startsWith("video/")
  }

  return MEDIA_EXTENSION.test(attachment.name)
}

/**
 * Gets the URL from the last media-gallery item in container components on a message.
 *
 * @param message - Discord message whose container components are inspected.
 * @returns The last media-gallery URL found, or an empty string when none exists.
 */
export function getUrlFromComponent(message: Message<boolean>): string {
  let url = ""
  for (const container of message.components) {
    if (container.type !== ComponentType.Container) continue

    for (const el of container.components) {
      if (el.type !== ComponentType.MediaGallery) continue

      const last = el.items.at(-1)
      if (last) {
        url = last.media.data.url
      }
    }
  }

  return url
}

function getUrlFromSingleEmbed(embed: Embed): string {
  const image = embed.image?.proxyURL ?? embed.image?.url
  const thumbnail = embed.thumbnail?.proxyURL ?? embed.thumbnail?.url

  // GIF-picker (Tenor/Giphy) embeds are "gifv": the animation is only in the video,
  // the thumbnail is a static frame. Video links (YouTube etc.) have no proxyURL.
  if (embed.data.type === EmbedType.GIFV) {
    return embed.video?.proxyURL ?? embed.video?.url ?? image ?? thumbnail ?? ""
  }

  if (embed.data.type === EmbedType.Video && embed.video?.proxyURL) {
    return embed.video.proxyURL
  }

  // Direct image links put the media in the thumbnail; bot embeds use the image field.
  return image ?? thumbnail ?? ""
}

/**
 * Gets a media URL from a message's embeds.
 *
 * Later embeds replace URLs found in earlier embeds.
 *
 * @param embeds - Embeds to inspect.
 * @returns The last embed media URL, or an empty string when none exists.
 */
export function getUrlFromEmbed(embeds: Embed[]): string {
  let url = ""

  for (const embed of embeds) {
    url = getUrlFromSingleEmbed(embed) || url
  }

  return url
}

function getUrlFromSticker(message: Message<boolean>): string {
  const sticker = message.stickers.find(s => s.format !== StickerFormatType.Lottie)
  return sticker?.url ?? ""
}

/**
 * Finds media on a single message: attachments, media-gallery components, embeds, then stickers.
 */
export function getMediaUrlFromMessage(message: Message<boolean>): string {
  const attachment = message.attachments.find(isMediaAttachment)
  if (attachment) {
    return attachment.url
  }

  return getUrlFromComponent(message) || getUrlFromEmbed(message.embeds) || getUrlFromSticker(message)
}

/**
 * Discord adds link embeds asynchronously, so a message that was just sent with a link
 * usually has no embeds yet. Refetch it for a short while until the embed shows up.
 */
async function waitForEmbeds(message: Message<boolean>): Promise<Message<boolean>> {
  if (message.embeds.length > 0 || !URL_PATTERN.test(message.content)) {
    return message
  }

  let current = message
  const deadline = Date.now() + config.embedWaitTimeoutMs
  while (Date.now() < deadline) {
    await sleep(config.embedPollIntervalMs)
    try {
      current = await current.fetch(true)
    } catch {
      return current
    }
    if (current.embeds.length > 0) {
      return current
    }
  }

  return current
}

/**
 * Resolves media from the message referenced by a reply.
 *
 * @param message - Reply message whose referenced message is inspected.
 * @returns A media URL, or an empty string when there is no accessible reference or media.
 */
async function getUrlFromReference(message: Message<boolean>): Promise<string> {
  if (!message.reference?.messageId) {
    return ""
  }

  try {
    const repliedToMessage = await message.fetchReference()
    return getMediaUrlFromMessage(repliedToMessage)
  } catch {
    // The referenced message may have been deleted or be inaccessible.
    return ""
  }
}

/**
 * Resolves media for a command message.
 *
 * Order: the message's own media (waiting briefly for link embeds), a raw link in its
 * text, the replied-to message, then recent channel history.
 *
 * @param message - Message that supplies the direct media and channel context.
 * @returns A media URL, or an empty string when no matching media is found.
 */
export async function getAttachementUrl(message: Message<boolean>): Promise<string> {
  const ownUrl = getMediaUrlFromMessage(await waitForEmbeds(message))
  if (ownUrl) {
    return ownUrl
  }

  // Embeds can be missing entirely (embeds disabled, slow unfurl), so fall back to the raw link.
  const linkedUrl = URL_PATTERN.exec(message.content)?.[0]
  if (linkedUrl) {
    return linkedUrl
  }

  const referenceUrl = await getUrlFromReference(message)
  if (referenceUrl) {
    return referenceUrl
  }

  const fetched = await message.channel.messages.fetch({ limit: config.messageSearchLimit })
  for (const [, channelMsg] of fetched) {
    if (channelMsg.id === message.id) continue

    const url = getMediaUrlFromMessage(channelMsg)
    if (url) {
      return url
    }
  }

  return ""
}
