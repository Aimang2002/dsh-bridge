/**
 * Validate a market index with the validator DSH itself ships.
 *
 * Running DSH's own `parseMarketIndex` — not a hand-written schema check — is the
 * point: a listing that this accepts is one the Discover page will accept.
 *
 *   node validate.mjs market/index.json https://example.com/index.json
 */

import path from 'node:path'

const [, , file, indexUrl] = process.argv
if (!file || !indexUrl) throw new Error('usage: node validate.mjs <index.json> <index-url>')

// DSH_INSTALL_DIR points at .../node_modules/@deepseek-ai/dsh; the validator is a
// sibling package, so one level up and across.
const validator = path.resolve(
  process.env.DSH_INSTALL_DIR
    ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh',
  '..',
  'dsh-plugin-market-index',
)

const { parseMarketIndex, marketInstallTarget } = await import(validator + '/lib/index.js')
const fs = await import('node:fs')

const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
const index = parseMarketIndex(raw, indexUrl)

console.log(`✓ index "${index.title.en}" parsed`)
console.log(`  plugins: ${index.plugins.length}`)

for (const plugin of index.plugins) {
  console.log(`  ${plugin.name}`)
  for (const version of plugin.versions) {
    // The second argument is the validated version record, not its version string.
    const target = marketInstallTarget(plugin.name, version)
    console.log(`    ${version.version} -> ${target.spec}`)
    if (target.registry) console.log(`      registry: ${target.registry}`)
    if (version.engines.dsh) console.log(`      engines.dsh: ${version.engines.dsh}`)
  }
  if (plugin.icon) {
    const inline = plugin.icon.startsWith('data:')
    console.log(`    icon: ${inline ? 'inline' : plugin.icon}`)
  }
}
