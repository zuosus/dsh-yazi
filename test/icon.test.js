import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

test('the bundle exports a local WebP icon, not an SVG', () => {
  assert.equal(manifest.exports['./icon'], './icon.webp')
  assert.ok(manifest.files.includes('icon.webp'))
  assert.equal(manifest.files.includes('icon.svg'), false)
})

test('the exported icon is a valid, small WebP inside the package', () => {
  const path = join(ROOT, 'icon.webp')
  assert.ok(existsSync(path), 'icon.webp must be present at the package root')
  const bytes = readFileSync(path)
  // RIFF....WEBPVP8 (lossy) or VP8L (lossless): confirm the bytes really decode
  // as WebP instead of trusting a renamed file.
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP')
  assert.match(bytes.toString('ascii', 12, 16), /^VP8[XL ]?$/)
  assert.ok(bytes.length <= 256 * 1024, 'icon must stay under the 256 KiB plugin limit')
})

test('the legacy SVG icon and its unused client component are gone', () => {
  assert.equal(existsSync(join(ROOT, 'icon.svg')), false)
  const assets = readFileSync(join(ROOT, 'src', 'client', 'assets.js'), 'utf8')
  assert.equal(/YaziIcon/.test(assets), false)
})
