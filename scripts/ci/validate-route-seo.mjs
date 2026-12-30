#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const exists = (p) => fs.existsSync(path.join(root, p))

const pageFilePattern = /^page\.(tsx|ts|jsx|js)$/
const testFilePattern = /\.(test|spec)\.(tsx|ts|jsx|js)$/
const testOnlyDirectories = new Set(['__tests__', '__mocks__', '__fixtures__'])

function collectFiles(dir, matcher = null) {
  const absDir = path.join(root, dir)
  if (!fs.existsSync(absDir)) return []

  const files = []

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name)

      if (entry.isDirectory()) {
        if (testOnlyDirectories.has(entry.name)) continue
        walk(fullPath)
        continue
      }

      if (!entry.isFile()) continue
      if (testFilePattern.test(entry.name)) continue
      if (matcher && !matcher(entry.name)) continue

      files.push(path.relative(root, fullPath).split(path.sep).join('/'))
    }
  }

  walk(absDir)
  return files
}

const pageFiles = collectFiles('app', (name) => pageFilePattern.test(name))
const routeHandlerFiles = collectFiles('app', (name) => name === 'route.ts')
const sourceFiles = [
  ...collectFiles('app'),
  ...collectFiles('components'),
  ...collectFiles('lib'),
]

const toRoute = (file) => {
  const withoutApp = file.replace(/^app\//, '')
  const rel = withoutApp.replace(/(^|\/)(?:page\.(tsx|ts|jsx|js)|route\.ts)$/, '')
  if (!rel) return '/'
  return '/' + rel.split('/').filter(Boolean).filter((s) => !/^\(.*\)$/.test(s)).join('/')
}
const isDynamic = (r) => /\[[^\]]+\]/.test(r)
const hasGsp = (txt) => /export\s+(async\s+)?function\s+generateStaticParams/.test(txt) || /export\s+const\s+generateStaticParams\s*=/.test(txt) || /export\s*\{[^}]*generateStaticParams[^}]*\}/s.test(txt)

const routes = pageFiles.map((f) => ({ file: f, route: toRoute(f), dynamic: isDynamic(toRoute(f)), gsp: hasGsp(read(f)) }))
const routeHandlerRoutes = routeHandlerFiles.map((f) => toRoute(f))
const staticRoutes = new Set([
  ...routes.filter((r) => !r.dynamic).map((r) => r.route),
  ...routeHandlerRoutes.filter((route) => !isDynamic(route)),
])
const dynamicRoutes = routes.filter((r) => r.dynamic)
const dynamicRouteHandlers = routeHandlerRoutes.filter(isDynamic)
const publicRoot = path.resolve(root, 'public')
const hasPublicAsset = (route) => {
  const candidate = path.resolve(publicRoot, `.${route}`)
  return candidate.startsWith(`${publicRoot}${path.sep}`) && exists(path.relative(root, candidate)) && fs.statSync(candidate).isFile()
}
const matchesDynamicRoute = (route, candidate) => {
  const parts = route.split('/').filter(Boolean)
  let pattern = '^'
  for (const part of parts) {
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(part)) pattern += '(?:/.+)?'
    else if (/^\[\.\.\.[^\]]+\]$/.test(part)) pattern += '/.+'
    else if (/^\[[^\]]+\]$/.test(part)) pattern += '/[^/]+'
    else pattern += `/${part.replace(/[|\\{}()[\]^$+*?.-]/g, '\\$&')}`
  }
  return new RegExp(`${pattern}/?$`).test(candidate)
}

const errors = []
const warnings = []

const requiredNativeStaticRoutes = [
  {
    route: '/lead-magnets/adhd-supplement-starter-checklist',
    legacyPublicFile: 'public/lead-magnets/adhd-supplement-starter-checklist.html',
  },
]

for (const required of requiredNativeStaticRoutes) {
  if (!staticRoutes.has(required.route)) {
    errors.push(`Required native static route is missing: ${required.route}`)
  }
  if (exists(required.legacyPublicFile)) {
    errors.push(`Native static route still conflicts with legacy public HTML: ${required.legacyPublicFile}`)
  }
}

for (const r of routes) {
  if (!r.route.startsWith('/')) errors.push(`Invalid route path ${r.route} from ${r.file}`)

  if (r.route.startsWith('/guides/')) {
    const pageSource = read(r.file)
    if (pageSource.includes('articles/${SLUG}')) {
      errors.push(`Guide route contains legacy /articles structured-data URL: ${r.route} (${r.file})`)
    }
  }
}
for (const r of dynamicRoutes) if (!r.gsp) errors.push(`Dynamic route missing generateStaticParams: ${r.route} (${r.file})`)

if (exists('app/sitemap.ts')) {
  const sitemapText = read('app/sitemap.ts')
  const literals = [...sitemapText.matchAll(/route\('([^']+)'/g)].map((m) => m[1])
  for (const rt of literals) {
    if (rt !== '/' && !staticRoutes.has(rt)) warnings.push(`Sitemap literal route not found in static app routes: ${rt}`)
  }
} else if (!exists('public/sitemap.xml') && !exists('out/sitemap.xml')) {
  warnings.push('No sitemap source found (app/sitemap.ts, public/sitemap.xml, out/sitemap.xml).')
}

if (exists('app/robots.ts')) {
  const robotsText = read('app/robots.ts')
  if (/disallow:\s*['"]\//i.test(robotsText)) errors.push('robots.ts appears to disallow the whole site.')
}

const hrefRegexes = [/href\s*=\s*["'`]([^"'`]+)["'`]/g, /href\s*:\s*["'`]([^"'`]+)["'`]/g]
for (const sf of sourceFiles) {
  const txt = read(sf)
  for (const rx of hrefRegexes) {
    for (const m of txt.matchAll(rx)) {
      const href = m[1]
      if (!href || href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('#')) continue
      if (!href.startsWith('/')) continue
      if (href.includes('${')) {
        if (/^\/\$\{/.test(href)) continue
        const pathOnly = href.split('?')[0].split('#')[0]
        const templateIndex = pathOnly.indexOf('${')
        const dynamicPrefix = (templateIndex >= 0 ? pathOnly.slice(0, templateIndex) : pathOnly).replace(/\/+$/, '') || '/'
        const hasKnownPrefix = staticRoutes.has(dynamicPrefix)
          || dynamicRoutes.some((d) => dynamicPrefix.startsWith(d.route.split('[')[0].replace(/\/+$/, '') || '/'))
        if (!hasKnownPrefix) warnings.push(`Unresolved dynamic href in ${sf}: ${href}`)
        continue
      }
      const pathOnly = href.split('?')[0].split('#')[0]
      const normalized = pathOnly.replace(/\/+$/, '') || '/'
      const existsStatic = staticRoutes.has(normalized)
      const matchesDynamic = [...dynamicRoutes.map((d) => d.route), ...dynamicRouteHandlers].some((route) => matchesDynamicRoute(route, normalized))
      if (!existsStatic && !matchesDynamic && !hasPublicAsset(normalized)) warnings.push(`Broken internal href ${href} in ${sf}`)
    }
  }
}

for (const doc of ['README.md', 'SPEC.md', 'AGENTS.md']) {
  if (!exists(doc)) continue
  const txt = read(doc)
  for (const m of txt.matchAll(/`(\/[a-zA-Z0-9_\-/[\]:*]+)`/g)) {
    const raw = m[1]
    if (raw.includes(':') || raw.includes('*') || raw.includes('[')) continue
    const route = raw.replace(/\/+$/, '') || '/'
    if (!staticRoutes.has(route) && !dynamicRoutes.some((d) => route.startsWith(d.route.split('[')[0]))) {
      if (!raw.startsWith('/public/')) warnings.push(`Doc route reference may be stale in ${doc}: ${raw}`)
    }
  }
}

if (warnings.length) {
  console.log('Warnings:')
  warnings.forEach((w) => console.log(`- ${w}`))
}
if (errors.length) {
  console.error('Errors:')
  errors.forEach((e) => console.error(`- ${e}`))
  process.exit(1)
}
console.log(`validate-route-seo passed. Checked ${routes.length} app routes and ${sourceFiles.length} source files.`)
