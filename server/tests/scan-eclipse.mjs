import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  collectEclipseUnits,
  prepareBdfForProject,
} from '../../scripts/scan-parasoft-cpu0.mjs'
import {
  pathKey,
  selectScanTargets,
} from '../../scripts/scan-parasoft-scope.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-scan-eclipse-test-'))

try {
  const checkout = path.join(tempRoot, 'firmware')
  const projectDir = path.join(checkout, 'cpu0app', 'GC9005LIB')
  const debugDir = path.join(projectDir, 'Debug')
  const mainSource = path.join(projectDir, 'applications', 'Main', 'main.c')
  const cxxSource = path.join(projectDir, 'rt-thread', 'cplusplus', 'cxx.cpp')
  const sharedHeader = path.join(projectDir, 'include', 'config.h')
  for (const file of [mainSource, cxxSource, sharedHeader]) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '')
  }
  mkdirSync(debugDir, { recursive: true })
  const escapeColon = (absolute) => absolute.replace(/^([A-Za-z]):/, '$1\\:')
  writeFileSync(
    path.join(debugDir, 'applications-Main-main.d'),
    [
      'applications/Main/main.o: \\',
      ' ../applications/Main/main.c \\',
      ` ${escapeColon(sharedHeader)} \\`,
      ' C\\:\\fake\\include\\sys.h',
      '',
    ].join('\n'),
  )
  writeFileSync(
    path.join(debugDir, 'rt-thread-cplusplus-cxx.d'),
    [
      'rt-thread/cplusplus/cxx.o: \\',
      ' ../rt-thread/cplusplus/cxx.cpp \\',
      ` ${escapeColon(sharedHeader)}`,
      '',
    ].join('\n'),
  )

  const units = collectEclipseUnits({ checkout, debugDir })
  assert.equal(units.projectUnits.length, 2)
  assert.equal(units.dependencies.size, 2)
  assert.deepEqual(units.projectUnits, [
    'cpu0app/GC9005LIB/applications/Main/main.c',
    'cpu0app/GC9005LIB/rt-thread/cplusplus/cxx.cpp',
  ])
  assert.equal(
    units.objectByKey.get(pathKey('cpu0app/GC9005LIB/applications/Main/main.c')),
    'applications/Main/main.o',
  )
  assert.equal(
    units.resources.get(pathKey('cpu0app/GC9005LIB/applications/Main/main.c')),
    'Main/main.c',
  )
  assert.equal(
    units.resources.get(pathKey('cpu0app/GC9005LIB/rt-thread/cplusplus/cxx.cpp')),
    'cplusplus/cxx.cpp',
  )

  const headerChanged = selectScanTargets({
    changedFiles: [
      {
        path: 'cpu0app/GC9005LIB/include/config.h',
        oldPath: 'cpu0app/GC9005LIB/include/config.h',
        status: 'modified',
      },
    ],
    projectUnits: units.projectUnits,
    dependencies: units.dependencies,
  })
  assert.equal(headerChanged.scope, 'impacted-units')
  assert.equal(headerChanged.fallbackReason, '')
  assert.deepEqual(headerChanged.targets, [
    'cpu0app/GC9005LIB/applications/Main/main.c',
    'cpu0app/GC9005LIB/rt-thread/cplusplus/cxx.cpp',
  ])

  const sourceChanged = selectScanTargets({
    changedFiles: [
      {
        path: 'cpu0app/GC9005LIB/applications/Main/main.c',
        oldPath: 'cpu0app/GC9005LIB/applications/Main/main.c',
        status: 'modified',
      },
    ],
    projectUnits: units.projectUnits,
    dependencies: units.dependencies,
  })
  assert.equal(sourceChanged.scope, 'changed-units')
  assert.deepEqual(sourceChanged.targets, [
    'cpu0app/GC9005LIB/applications/Main/main.c',
  ])

  const bdfFile = path.join(debugDir, 'cpu0.bdf')
  const normalizedBdf = path.join(debugDir, 'cpu0-normalized.bdf')
  writeFileSync(
    bdfFile,
    [
      '------- cpptestscan v.10.6.1 -------',
      `working_dir=${debugDir}`,
      'project_name=GC9005LIB',
      'arg=riscv-nuclei-elf-gcc',
      'arg=-march=rv32imafc',
      'arg=-c',
      'arg=../applications/Main/main.c',
      '',
    ].join('\r\n'),
  )
  prepareBdfForProject({ bdfFile, projectDir, outputFile: normalizedBdf })
  const normalized = readFileSync(normalizedBdf, 'utf8')
  assert.match(normalized, new RegExp(`working_dir=${projectDir.replace(/\\/g, '\\\\')}`))
  assert.match(normalized, /arg=applications\/Main\/main\.c/)

  console.log(JSON.stringify({ ok: true, units: units.projectUnits.length, sourceChanged: 1 }))
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
