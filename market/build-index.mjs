/**
 * Build a plugin market index (format 1) for this bundle.
 *
 * The index is a JSON document listing installable bundles. DSH reads it only
 * when a user adds its URL under Discover, so publishing means hosting this file
 * at an https URL, not submitting anywhere.
 *
 *   node build-index.mjs --repo https://github.com/<owner>/<repo> \
 *                        --commit <40-hex-sha> [--path plugin] --out index.json
 *
 * The commit must be the one that contains the package; a market version pinned
 * to a commit is immutable, which is what makes the listing auditable.
 */

import fs from 'node:fs'
import path from 'node:path'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}

const repo = arg('repo')
const commit = arg('commit')
const pkgPath = arg('path', 'plugin')
const out = arg('out', 'market/index.json')

if (!repo) throw new Error('--repo is required, e.g. https://github.com/owner/name')
if (!/^[0-9a-f]{40}$/u.test(commit ?? '')) {
  throw new Error('--commit must be a lowercase 40-hex-digit commit SHA')
}

const here = path.dirname(new URL(import.meta.url).pathname)
const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', pkgPath, 'package.json'), 'utf8'))

// The icon travels inline so the index stays a single self-contained document:
// a relative icon would resolve against the index URL and force consumers to fetch
// a second file from a host they may not control.
const iconBytes = fs.readFileSync(path.join(here, '..', pkgPath, 'icon.svg'))
const icon = `data:image/svg+xml;base64,${iconBytes.toString('base64')}`

const publishedAt = Math.floor(Date.now() / 1000)

const index = {
  format: 1,
  title: { en: 'DeepSeek Harness bridge plugins', zh: 'DeepSeek Harness 桥接插件' },
  description: {
    en: 'Bundles that let another agent drive DeepSeek Harness.',
    zh: '让别的智能体驱动 DeepSeek Harness 的组合包。',
  },
  metadata: {
    categories: {
      integration: { title: { en: 'Integrations', zh: '集成' } },
    },
    labels: {
      automation: { title: { en: 'Automation', zh: '自动化' } },
      'multi-agent': { title: { en: 'Multi-agent', zh: '多智能体' } },
    },
    sortKeys: {},
  },
  plugins: [
    {
      name: manifest.name,
      title: { en: 'External agent bridge', zh: '外部智能体桥接' },
      description: {
        en: manifest.description,
        zh: '让别的智能体驱动一段在界面上可见的 DeepSeek Harness 对话，并按会话调整授权与思考等级。',
      },
      icon,
      ...(arg('author', '') === '' ? {} : { author: arg('author', '') }),
      homepage: arg('homepage', repo),
      repository: { url: repo, directory: pkgPath },
      metadata: {
        category: 'integration',
        keywords: manifest.keywords ?? [],
        labels: ['automation', 'multi-agent'],
        sortKeys: {},
      },
      versions: [
        {
          version: manifest.version,
          publishTimestamp: publishedAt,
          source: {
            type: 'git',
            url: repo,
            commit,
            ...(pkgPath === '.' ? {} : { path: pkgPath }),
          },
          engines: manifest.engines?.dsh === undefined ? {} : { dsh: manifest.engines.dsh },
        },
      ],
    },
  ],
}

fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify(index, null, 2) + '\n')
console.log(`wrote ${out}`)
console.log(`  plugin:  ${manifest.name}@${manifest.version}`)
console.log(`  source:  ${repo} @ ${commit.slice(0, 8)}${pkgPath === '.' ? '' : ` (${pkgPath})`}`)
console.log(`  icon:    ${iconBytes.length} bytes inline`)
console.log(`  engines: ${manifest.engines?.dsh ?? '(any)'}`)
