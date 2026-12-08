import { describe, expect, test } from "vitest"
import { boomerArgs, planBoomer, type MediaInfo } from "../src/lib/boomer/renderBoomer"
import { config } from "../src/config"

const media = (path: string, info: Partial<MediaInfo>) => ({
  path,
  info: { width: 300, height: 300, frames: 1, durationMs: 0, hasAlpha: true, ...info },
})

const staticBase = media("base.png", { width: 500, height: 400 })
const anim = (path: string, frames: number, frameMs = 100) =>
  media(path, { frames, durationMs: frames * frameMs })

describe("planBoomer", () => {
  test("plays the longest animation once and loops the shorter ones", () => {
    const plan = planBoomer({
      base: staticBase,
      overlays: [anim("a.gif", 36), anim("b.gif", 3)],
      randomizePositions: false,
    })
    expect(plan.durationSec).toBe(3.6)
    expect(plan.fps).toBe(10)
  })

  test("a fully static input renders a single frame", () => {
    const plan = planBoomer({ base: staticBase, overlays: [media("still.gif", {})], randomizePositions: false })
    expect(plan.durationSec).toBeCloseTo(1 / plan.fps)
  })

  test("caps duration and frame rate", () => {
    const plan = planBoomer({ base: anim("long.gif", 1000, 10), overlays: [], randomizePositions: false })
    expect(plan.fps).toBe(config.boomerMaxFps)
    expect(plan.durationSec * 1000).toBe(config.boomerMaxDurationMs)
  })

  test("downscales static and animated bases to the pixel budget", () => {
    for (const base of [media("big.jpg", { width: 2000, height: 1500 }), media("big.gif", { width: 2000, height: 1500, frames: 10, durationMs: 1000 })]) {
      const plan = planBoomer({ base, overlays: [], randomizePositions: false })
      expect(plan.base.width * plan.base.height).toBeLessThanOrEqual(config.boomerMaxPixels * 1.01)
      expect(plan.base.width / plan.base.height).toBeCloseTo(2000 / 1500, 1)
    }
  })

  test("only loops an animated base when something outlasts it", () => {
    const short = planBoomer({ base: anim("base.gif", 5), overlays: [anim("o.gif", 20)], randomizePositions: false })
    const long = planBoomer({ base: anim("base.gif", 50), overlays: [anim("o.gif", 20)], randomizePositions: false })
    expect(short.base.loops).toBe(true)
    expect(long.base.loops).toBe(false)
  })

  test("puts four overlays in four distinct corners and the effect centered on top", () => {
    const overlays = ["a", "b", "c", "d"].map((name) => media(`${name}.gif`, {}))
    const plan = planBoomer({ base: staticBase, overlays, effect: media("fx.gif", {}), randomizePositions: false })
    const { width: W, height: H } = plan.base

    const corners = new Set(plan.layers.slice(0, 4).map((l) => `${l.x === 0 ? "L" : "R"}${l.y === 0 ? "T" : "B"}`))
    expect(corners.size).toBe(4)
    for (const l of plan.layers.slice(0, 4)) {
      expect([0, W - l.width]).toContain(l.x)
      expect([0, H - l.height]).toContain(l.y)
    }

    const effect = plan.layers[4]!
    expect(effect.path).toBe("fx.gif")
    expect(Math.abs(effect.x + effect.width / 2 - W / 2)).toBeLessThanOrEqual(1)
  })

  test("shrinks overlays without transparency", () => {
    const plan = planBoomer({
      base: staticBase,
      overlays: [media("alpha.gif", {}), media("opaque.gif", { hasAlpha: false })],
      randomizePositions: false,
    })
    const [alpha, opaque] = plan.layers
    expect(opaque!.width * opaque!.height).toBeLessThan(alpha!.width * alpha!.height)
  })
})

describe("boomerArgs", () => {
  const plan = planBoomer({ base: staticBase, overlays: [anim("a.gif", 36)], randomizePositions: false })
  const args = boomerArgs(plan)
  const graph = args[args.indexOf("-filter_complex") + 1]!

  // palettegen only emits at EOF and paletteuse buffers every frame until then. With looping
  // inputs the graph is infinite, so the trim must end it *inside* the graph, before palettegen.
  // An output `-t` does not; that grew ffmpeg to ~25 GB before the OOM killer stepped in.
  test("trims inside the graph before palette generation", () => {
    const trim = graph.indexOf(`trim=duration=${plan.durationSec}`)
    expect(trim).toBeGreaterThan(-1)
    expect(trim).toBeLessThan(graph.indexOf("palettegen"))
    expect(args).not.toContain("-t")
  })

  test("writes a looping GIF to stdout", () => {
    expect(args.slice(-5)).toEqual(["-loop", String(config.gifLoopCount), "-f", "gif", "pipe:1"])
  })
})
