import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

// The hero convention: a PNG named exactly hero.png at the repo root,
// referenced as ./hero.png from both READMEs, and shipped in package.json.
test('hero.png exists at the package root and is a real PNG', () => {
  const path = join(ROOT, 'hero.png')
  assert.ok(existsSync(path), 'hero.png must be present at the package root')
  const bytes = readFileSync(path)
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A — do not trust a renamed file.
  assert.deepEqual(
    Array.from(bytes.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'hero.png must carry the PNG magic bytes',
  )
})

test('the legacy hero-yazi.png is gone', () => {
  assert.equal(existsSync(join(ROOT, 'hero-yazi.png')), false)
})

test('both READMEs reference ./hero.png and not the legacy name', () => {
  for (const readme of ['README.md', 'README.zh.md']) {
    const text = readFileSync(join(ROOT, readme), 'utf8')
    assert.match(text, /\.\/hero\.png/, `${readme} must reference ./hero.png`)
    assert.equal(/hero-yazi\.png/.test(text), false, `${readme} must not reference hero-yazi.png`)
  }
})

test('package.json ships hero.png and not the legacy name', () => {
  assert.ok(manifest.files.includes('hero.png'), 'package.json files must include hero.png')
  assert.equal(manifest.files.includes('hero-yazi.png'), false)
})
