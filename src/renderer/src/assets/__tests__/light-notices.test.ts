import { readFileSync } from 'node:fs'
import path from 'node:path'
import { compile } from '@tailwindcss/node'
import { describe, expect, it } from 'vitest'

const assets = path.resolve(__dirname, '..')
const SHADES = [50, 100, 200, 300, 400, 500, 600]

/** The declarations of the first rule with this selector. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  expect(at, selector).toBeGreaterThan(-1)
  return css.slice(at, css.indexOf('}', at))
}

/** What a custom property resolves to: the light theme's own value first, then the shared one. */
function resolve(css: string, name: string): string {
  const light = rule(css, ":root[data-theme='light']")
  const value = (light.match(new RegExp(`${name}: ([^;]+);`)) ??
    css.match(new RegExp(`${name}: ([^;]+);`)))![1]!
  const next = value.match(/^var\((--[\w-]+)\)$/)?.[1]
  return next ? resolve(css, next) : value
}

/** Linear red, green and blue of an oklch() colour. */
function linear(oklch: string): number[] {
  const [l, c, h] = oklch.match(/[\d.]+/g)!.map(Number) as [number, number, number]
  const [a, b] = [c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)]
  const L = l / 100
  const long = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const medium = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const short = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short
  ].map((value) => Math.min(1, Math.max(0, value)))
}
const luminance = ([r, g, b]: number[]): number => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!

describe('notices in the light theme', () => {
  it('writes amber words dark enough to read on the pale amber ground', async () => {
    const compiler = await compile(readFileSync(path.join(assets, 'main.css'), 'utf8'), {
      base: assets,
      onDependency: () => {}
    })
    const css = compiler.build(SHADES.map((shade) => `text-amber-${shade}`))
    // White with a tenth of amber over it: the ground of every notice.
    const ground = luminance(linear(resolve(css, '--color-amber-500')).map((v) => 0.9 + v * 0.1))
    for (const shade of SHADES) {
      const used = rule(css, `.text-amber-${shade}`).match(/color: var\((--[\w-]+)\)/)![1]!
      const contrast = (ground + 0.05) / (luminance(linear(resolve(css, used))) + 0.05)
      expect(contrast, `text-amber-${shade}`).toBeGreaterThan(4.5)
    }
  })
})
