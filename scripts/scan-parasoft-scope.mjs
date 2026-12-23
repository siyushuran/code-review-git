import path from 'node:path'

export const SOURCE_EXTENSIONS = new Set(['.c', '.cc', '.cpp', '.cxx'])
export const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.inc'])

export function pathKey(value) {
  const normalized = String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function repoRelativePath(root, candidate) {
  const raw = String(candidate || '').trim().replace(/\\/g, '/')
  if (!raw) return ''
  const absolute = /^[A-Za-z]:\//.test(raw) || path.isAbsolute(raw)
    ? path.resolve(raw)
    : path.resolve(root, raw)
  const relative = path.relative(path.resolve(root), absolute).replace(/\\/g, '/')
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return ''
  }
  return relative
}

export function parseNinjaDepsOutput({ text, outputUnits, root }) {
  const dependencies = new Map()
  const seenUnits = new Set()
  const invalidUnits = []
  let currentUnit = ''
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('    ')) {
      if (!currentUnit) continue
      const dep = repoRelativePath(root, line.trim())
      if (dep) dependencies.get(currentUnit).add(pathKey(dep))
      continue
    }
    currentUnit = ''
    const marker = line.indexOf(': #deps ')
    if (marker < 0) continue
    const output = line.slice(0, marker).trim()
    const unit = outputUnits.get(pathKey(output))
    if (!unit) continue
    const valid = line.slice(marker).includes('(VALID)')
    if (!valid) {
      invalidUnits.push(unit)
      continue
    }
    const unitKey = pathKey(unit)
    currentUnit = unitKey
    seenUnits.add(unitKey)
    if (!dependencies.has(unitKey)) dependencies.set(unitKey, new Set())
  }
  return { dependencies, seenUnits, invalidUnits }
}

export function selectScanTargets({
  changedFiles,
  projectUnits,
  dependencies = null,
  dependencyReason = '',
  forceFullReason = '',
}) {
  const changed = (changedFiles || [])
    .map((file) => ({
      path: String(file.path || '').replace(/\\/g, '/').replace(/^\.\//, ''),
      oldPath: String(file.oldPath || '').replace(/\\/g, '/').replace(/^\.\//, ''),
      status: String(file.status || 'modified'),
    }))
    .filter((file) => file.path)
  const unitByKey = new Map()
  for (const unit of projectUnits || []) {
    const normalized = String(unit || '').replace(/\\/g, '/').replace(/^\.\//, '')
    if (normalized) unitByKey.set(pathKey(normalized), normalized)
  }
  const changedHeaders = changed.filter(
    (file) =>
      HEADER_EXTENSIONS.has(path.extname(file.path).toLowerCase()) ||
      HEADER_EXTENSIONS.has(path.extname(file.oldPath).toLowerCase()),
  )
  const changedSources = changed.filter((file) => {
    if (file.status === 'deleted') return false
    return SOURCE_EXTENSIONS.has(path.extname(file.path).toLowerCase())
  })
  const missingChangedSources = changedSources
    .filter((file) => !unitByKey.has(pathKey(file.path)))
    .map((file) => file.path)
  const sourceTargets = changedSources
    .map((file) => unitByKey.get(pathKey(file.path)))
    .filter(Boolean)

  const fullScan = (reason) => ({
    targets: Array.from(unitByKey.values()).sort(),
    scope: 'full',
    fallbackReason: reason,
    changedHeaders: changedHeaders.map((file) => file.path),
    changedSources: changedSources.map((file) => file.path),
    missingChangedSources,
  })

  if (forceFullReason) return fullScan(forceFullReason)
  if (changedHeaders.length === 0) {
    return {
      targets: Array.from(new Set(sourceTargets)).sort(),
      scope: 'changed-units',
      fallbackReason: '',
      changedHeaders: [],
      changedSources: changedSources.map((file) => file.path),
      missingChangedSources,
    }
  }

  const destructiveHeader = changedHeaders.some(
    (file) =>
      file.status === 'deleted' ||
      file.status === 'renamed' ||
      (file.oldPath && pathKey(file.oldPath) !== pathKey(file.path)),
  )
  if (destructiveHeader) return fullScan('header_deleted_or_renamed')
  if (!(dependencies instanceof Map) || dependencies.size !== unitByKey.size) {
    return fullScan(dependencyReason || 'dependency_graph_incomplete')
  }
  const headerKeys = new Set(
    changedHeaders.flatMap((file) => [file.path, file.oldPath].filter(Boolean).map(pathKey)),
  )
  const impacted = []
  for (const [unitKey, unit] of unitByKey) {
    const deps = dependencies.get(unitKey)
    if (!(deps instanceof Set)) return fullScan('dependency_graph_incomplete')
    if (Array.from(headerKeys).some((headerKey) => deps.has(headerKey))) impacted.push(unit)
  }
  return {
    targets: Array.from(new Set([...impacted, ...sourceTargets])).sort(),
    scope: 'impacted-units',
    fallbackReason: '',
    changedHeaders: changedHeaders.map((file) => file.path),
    changedSources: changedSources.map((file) => file.path),
    missingChangedSources,
  }
}
