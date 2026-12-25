import fs from 'node:fs'
import os from 'node:os'
import path, { win32 } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  isOrcaCliErrorPayload,
  isUncPath,
  normalizeWorktreePathForBotMap,
  parseOrcaTabTitles,
  parseOrcaWorktreeBots,
  resolveBotNameForPath,
  resolveOrcaExecutable,
  runOrcaJson
} from './orca-cli'

test('joins custom tab labels to their exact connected terminal handles', () => {
  const pane = (handle: string, tabId: string, connected = true) => ({
    type: 'terminal', handle, tabId, title: 'agy', connected
  })
  const payload = { ok: true, result: { visualLayouts: [{ root: {
    type: 'group',
    tabs: [
      { tabId: 'tab-a', title: '#64', panes: pane('term-a', 'tab-a') },
      { tabId: 'tab-b', title: '#66', panes: {
        type: 'pane-split',
        first: pane('term-b1', 'tab-b'),
        second: pane('term-b2', 'tab-b')
      } },
      { tabId: 'tab-c', title: 'Terminal 12', panes: pane('term-generic', 'tab-c') },
      { tabId: 'tab-d', title: '#Other', panes: pane('term-closed', 'tab-d', false) },
      { tabId: 'tab-e', title: '#Wrong', panes: pane('term-other-tab', 'tab-a') },
      { tabId: 'tab-f', title: '#First', panes: pane('term-conflict', 'tab-f') },
      { tabId: 'tab-g', title: '#Second', panes: pane('term-conflict', 'tab-g') }
    ]
  } }] } }
  assert.deepEqual([...parseOrcaTabTitles(payload)], [
    ['term-a', '#64'], ['term-b1', '#66'], ['term-b2', '#66']
  ])
  assert.equal(parseOrcaTabTitles({ ok: false }).size, 0)
})

test('parses flat and nested worktree ps payloads, normalizes paths, prevents prefix collisions, and skips remote/WSL hosts', () => {
  const envelopePayload = {
    ok: true,
    result: {
      worktrees: [
        { path: '/repo/a/', bot: 'BotAlpha', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/a/nested///', bot: 'BotNested', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/a/.worktrees/manual', bot: null, hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/manual', bot: '   ', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/archived-swap', bot: 'OldArchivedBot', hostId: 'local', workspaceKind: 'git', isArchived: true },
        { path: '/repo/archived-swap', bot: null, hostId: 'local', workspaceKind: 'git', isArchived: false },
        { path: '/repo/active-beats-archived', bot: 'ActiveBot', hostId: 'local', workspaceKind: 'git', isArchived: false },
        { path: '/repo/active-beats-archived', bot: 'ArchivedOther', hostId: 'local', workspaceKind: 'git', isArchived: true },
        { path: '/repo/ssh', bot: 'RemoteBot', hostId: 'ssh:prod', workspaceKind: 'ssh' },
        { path: '/repo/legacy-ssh', bot: 'LegacySshBot', connectionId: 'ssh:legacy-host', workspaceKind: 'git' },
        { path: '/repo/wsl-kind', bot: 'WslBot', hostId: 'local', workspaceKind: 'wsl' },
        { path: '/repo/wsl-distro', bot: 'WslDistroBot', hostId: 'local', workspaceKind: 'git', wslDistro: 'Ubuntu-24.04' },
        { path: '/repo/wsl-conn', bot: 'WslConnBot', hostId: 'local', workspaceKind: 'folder-workspace', connectionId: 'wsl:Ubuntu' },
        { path: String.raw`\\wsl.localhost\Ubuntu\home\dev\repo`, bot: 'WslUncBot', hostId: 'local', workspaceKind: 'git' },
        { path: String.raw`\\wsl$\Ubuntu\home\dev\repo2`, bot: 'WslDollarBot', hostId: 'local', workspaceKind: 'git' },
        {
          path: '/repo/exec-remote',
          bot: 'ExecRemoteBot',
          identity: { executionHostId: 'remote-box' }
        },
        { path: 'C:\\Users\\Dev\\Work\\BotWin\\', bot: 'WinBot', hostId: 'local' }
      ]
    }
  }
  const map = parseOrcaWorktreeBots(envelopePayload)
  assert.equal(map.get('/repo/a'), 'BotAlpha')
  assert.equal(map.get('/repo/a/nested'), 'BotNested')
  assert.equal(map.get('/repo/a/.worktrees/manual'), null)
  assert.equal(map.get('/repo/manual'), null)
  assert.equal(map.get('/repo/archived-swap'), null)
  assert.equal(map.get('/repo/active-beats-archived'), 'ActiveBot')
  assert.equal(map.get('c:/users/dev/work/botwin'), 'WinBot')
  assert.equal(map.has('/repo/ssh'), false)
  assert.equal(map.has('/repo/legacy-ssh'), false)
  assert.equal(map.has('/repo/wsl-kind'), false)
  assert.equal(map.has('/repo/wsl-distro'), false)
  assert.equal(map.has('/repo/wsl-conn'), false)
  assert.equal(map.has('//wsl.localhost/ubuntu/home/dev/repo'), false)
  assert.equal(map.has('//wsl$/ubuntu/home/dev/repo2'), false)
  assert.equal(map.has('/repo/exec-remote'), false)

  // Safe path matching: exact match, child prefix, longest nested root, manual sentinel override, dot-dot normalization
  assert.equal(resolveBotNameForPath('/repo/a', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a/sub/dir', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a/nested/file', map), 'BotNested')
  assert.equal(resolveBotNameForPath('/repo/a/.worktrees/manual', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/.worktrees/manual/src/index.ts', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/../b', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/./sub', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a2', map), null)
  assert.equal(resolveBotNameForPath('/repo/a2/sub', map), null)
  assert.equal(resolveBotNameForPath(String.raw`c:\users\dev\work\botwin\src`, map, 'win32'), 'WinBot')
  assert.equal(resolveBotNameForPath(String.raw`C:\Users\Dev\Work\BotWin\..\Other`, map, 'win32'), null)
  assert.equal(resolveBotNameForPath(String.raw`C:\Users\Dev\Work\BotWin2`, map, 'win32'), null)
  assert.equal(isUncPath(String.raw`\\server\share\repo`), true)
  assert.equal(isUncPath('//wsl.localhost/Ubuntu/repo'), true)
  assert.equal(isUncPath('/Users/dev/repo'), false)
  assert.equal(isOrcaCliErrorPayload({ ok: false, error: 'offline' }), true)
  assert.equal(isOrcaCliErrorPayload({ ok: true, result: {} }), false)

  // Flat array and nested repo objects
  const flatMap = parseOrcaWorktreeBots([{ path: '/flat/wt/', bot: 'FlatBot' }])
  assert.equal(flatMap.get('/flat/wt'), 'FlatBot')

  const nestedReposMap = parseOrcaWorktreeBots({
    repos: [{ name: 'r1', worktrees: [{ path: '/nested/repo/wt', bot: 'NestedRepoBot' }] }]
  })
  assert.equal(nestedReposMap.get('/nested/repo/wt'), 'NestedRepoBot')

  // Malformed / error / cyclic inputs degrade gracefully
  assert.equal(parseOrcaWorktreeBots(null).size, 0)
  assert.equal(parseOrcaWorktreeBots('bad').size, 0)
  assert.equal(parseOrcaWorktreeBots({ ok: false, result: { worktrees: [{ path: '/x', bot: 'B' }] } }).size, 0)
  const cyclic: Record<string, unknown> = {}
  cyclic.result = cyclic
  assert.equal(parseOrcaWorktreeBots(cyclic).size, 0)
  assert.equal(normalizeWorktreePathForBotMap('   '), null)
})

test('selects the bundled Windows CLI even when the desktop exe has the same name', () => {
  const desktop = String.raw`D:\Orca Preview\Orca.exe`
  const cli = String.raw`D:\Orca Preview\resources\bin\orca.exe`
  assert.equal(resolveOrcaExecutable('', 'win32', desktop), cli)
  assert.equal(resolveOrcaExecutable(' custom-cli ', 'win32', desktop), 'custom-cli')
  assert.equal(resolveOrcaExecutable('', 'darwin', desktop), 'orca')
})

test('resolves Windows bun-aot runtime paths without truncating outer resources folders', () => {
  const bunAot = String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\runtime\bun-aot\orca-runtime.exe`
  assert.equal(
    resolveOrcaExecutable('', 'win32', bunAot),
    String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\bin\orca.exe`
  )

  // Outer path contains "resources": bun-aot must match innermost \resources
  const nestedResourcesBunAot = String.raw`C:\Users\dev\resources\orca\resources\runtime\bun-aot\orca-runtime.exe`
  assert.equal(
    resolveOrcaExecutable('', 'win32', nestedResourcesBunAot),
    String.raw`C:\Users\dev\resources\orca\resources\bin\orca.exe`
  )

  // Outer path contains "resources\runtime": greedy match must still pick innermost \resources
  const nestedResourcesRuntimeBunAot = String.raw`C:\Users\dev\resources\runtime\sandbox\orca\resources\runtime\bun-aot\orca-runtime.exe`
  assert.equal(
    resolveOrcaExecutable('', 'win32', nestedResourcesRuntimeBunAot),
    String.raw`C:\Users\dev\resources\runtime\sandbox\orca\resources\bin\orca.exe`
  )

  // Outer path contains "resources": legacy Electron Orca.exe must NOT truncate to C:\Users\dev\resources
  const nestedResourcesElectron = String.raw`C:\Users\dev\resources\orca\Orca.exe`
  assert.equal(
    resolveOrcaExecutable('', 'win32', nestedResourcesElectron),
    String.raw`C:\Users\dev\resources\orca\resources\bin\orca.exe`
  )

  // Forward slashes in Windows execPath are normalized before matching
  const forwardSlashBunAot =
    'C:/Users/alice/AppData/Local/Programs/orca/resources/runtime/bun-aot/orca-runtime.exe'
  assert.equal(
    resolveOrcaExecutable('', 'win32', forwardSlashBunAot),
    String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\bin\orca.exe`
  )

  // Executable directly inside \resources\ or \resources\runtime\ (case-insensitive)
  assert.equal(
    resolveOrcaExecutable(
      '',
      'win32',
      String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\orca-runtime.exe`
    ),
    String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\bin\orca.exe`
  )
  assert.equal(
    resolveOrcaExecutable(
      '',
      'win32',
      String.raw`C:\Apps\Orca\RESOURCES\Runtime\orca-runtime.exe`
    ),
    String.raw`C:\Apps\Orca\RESOURCES\bin\orca.exe`
  )

  // Empty execPath on win32 falls back to orca.exe; linux stays 'orca'
  assert.equal(resolveOrcaExecutable('', 'win32', ''), 'orca.exe')
  assert.equal(resolveOrcaExecutable('', 'linux', '/opt/orca/resources/runtime/bun-aot/orca-runtime'), 'orca')
})

test('prioritizes ORCA_BIN over ORCA_CLI_COMMAND and isolates explicit empty override', () => {
  const prevBin = process.env.ORCA_BIN
  const prevCmd = process.env.ORCA_CLI_COMMAND
  const bunAot = String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\runtime\bun-aot\orca-runtime.exe`
  const expectedCli = String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\bin\orca.exe`

  try {
    process.env.ORCA_BIN = '  /custom/orca-bin  '
    process.env.ORCA_CLI_COMMAND = '/env/orca-cli-cmd'
    assert.equal(resolveOrcaExecutable(undefined, 'win32', bunAot), '/custom/orca-bin')
    assert.equal(resolveOrcaExecutable('', 'win32', bunAot), expectedCli)
    assert.equal(resolveOrcaExecutable('', 'darwin', '/Applications/Orca.app/Contents/MacOS/Orca'), 'orca')

    delete process.env.ORCA_BIN
    assert.equal(resolveOrcaExecutable(undefined, 'win32', bunAot), '/env/orca-cli-cmd')
    assert.equal(resolveOrcaExecutable('', 'win32', bunAot), expectedCli)

    process.env.ORCA_BIN = '   '
    process.env.ORCA_CLI_COMMAND = '  /env/orca-cli-cmd  '
    assert.equal(resolveOrcaExecutable(undefined, 'darwin', '/bin/node'), '/env/orca-cli-cmd')

    delete process.env.ORCA_BIN
    delete process.env.ORCA_CLI_COMMAND
    assert.equal(resolveOrcaExecutable(undefined, 'win32', bunAot), expectedCli)
  } finally {
    if (prevBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevBin
    if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCmd
  }
})

test('runOrcaJson falls back across win32 candidates in priority order on ENOENT and ignores non-ENOENT', async () => {
  const enoent = (bin: string) => Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' })

  // 1. Candidate priority & deduplication when primary (stale ORCA_CLI_COMMAND) fails with ENOENT
  {
    const probed: string[] = []
    const executed: string[] = []
    const target = String.raw`C:\Program Files\orca\resources\bin\orca.exe`
    const result = await runOrcaJson(['account', 'list', '--json'], new AbortController().signal, 5000, {
      platform: 'win32',
      execPath: String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\runtime\bun-aot\orca-runtime.exe`,
      resourcesPath: String.raw`C:\CustomResources`,
      env: {
        ORCA_CLI_COMMAND: String.raw`C:\Stale\orca.exe`,
        ORCA_CLI_BIN_DIR: String.raw`C:\EnvBinDir`,
        LOCALAPPDATA: String.raw`C:\Users\alice\AppData\Local`,
        ProgramFiles: String.raw`C:\Program Files`
      },
      existsSync: (p) => {
        probed.push(p)
        return p.toLowerCase() === target.toLowerCase()
      },
      execFileJson: async (bin) => {
        executed.push(bin)
        if (bin === String.raw`C:\Stale\orca.exe`) throw enoent(bin)
        return { ok: true, bin }
      }
    })

    assert.deepEqual(result, { ok: true, bin: target })
    assert.deepEqual(executed, [String.raw`C:\Stale\orca.exe`, target])
    // Primary (stale ORCA_CLI_COMMAND) is excluded from probes; priority order is strict and deduplicated
    assert.equal(probed.includes(String.raw`C:\Stale\orca.exe`), false)
    assert.equal(probed[0], String.raw`C:\EnvBinDir\orca.exe`)
    assert.equal(probed[1], String.raw`C:\CustomResources\bin\orca.exe`)
    assert.ok(
      probed.indexOf(String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\bin\orca.exe`) > 1
    )
    assert.equal(probed[probed.length - 1], target)
    // Verify deduplication: Programs\orca\resources\bin\orca.exe appears only once despite matching ancestor & LOCALAPPDATA
    const localInstallMatches = probed.filter(
      (p) => p.toLowerCase() === String.raw`c:\users\alice\appdata\local\programs\orca\resources\bin\orca.exe`
    )
    assert.equal(localInstallMatches.length, 1)
  }

  // 2. Ancestor walk finds <ancestor>\bin\orca.exe when ORCA_CLI_COMMAND/BIN_DIR/resourcesPath are absent
  {
    const executed: string[] = []
    const ancestorBin = String.raw`D:\Portable\Orca\bin\orca.exe`
    const result = await runOrcaJson(['worktree', 'ps', '--json'], new AbortController().signal, 5000, {
      platform: 'win32',
      execPath: String.raw`D:\Portable\Orca\nested\deep\orca-runtime.exe`,
      env: {},
      existsSync: (p) => p.toLowerCase() === ancestorBin.toLowerCase(),
      execFileJson: async (bin) => {
        executed.push(bin)
        if (executed.length === 1) throw enoent(bin)
        return { ok: true, via: 'ancestor' }
      }
    })
    assert.deepEqual(result, { ok: true, via: 'ancestor' })
    assert.deepEqual(executed, [
      String.raw`D:\Portable\Orca\nested\deep\resources\bin\orca.exe`,
      ancestorBin
    ])
  }

  // 3. Non-ENOENT error does NOT trigger fallback
  {
    const executed: string[] = []
    let caughtCode: string | undefined
    try {
      await runOrcaJson(['account', 'list', '--json'], new AbortController().signal, 5000, {
        platform: 'win32',
        execPath: String.raw`D:\Orca\resources\runtime\bun-aot\orca-runtime.exe`,
        env: { ORCA_CLI_BIN_DIR: String.raw`D:\Fallback` },
        existsSync: () => true,
        execFileJson: async (bin) => {
          executed.push(bin)
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        }
      })
    } catch (err) {
      caughtCode = (err as { code?: string }).code
    }
    assert.equal(caughtCode, 'EACCES')
    assert.equal(executed.length, 1)
  }
})

test('runOrcaJson falls back to darwin app bundle derived from execPath on ENOENT', async () => {
  const enoent = (bin: string) => Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' })

  // Cross-platform verification via injected deps (runs on Windows, macOS, and Linux)
  {
    const probed: string[] = []
    const previewBin = '/Users/alice/Applications/Orca Preview.app/Contents/Resources/bin/orca'
    const result = await runOrcaJson(['--version'], new AbortController().signal, 5000, {
      platform: 'darwin',
      execPath:
        '/Users/alice/Applications/Orca Preview.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      env: { ORCA_CLI_COMMAND: '/nonexistent/stale-orca' },
      existsSync: (p) => {
        probed.push(p)
        return p === previewBin
      },
      execFileJson: async (bin) => {
        if (bin === '/nonexistent/stale-orca') throw enoent(bin)
        return { ok: true, bin }
      }
    })
    assert.deepEqual(result, { ok: true, bin: previewBin })
    assert.equal(probed.includes('/nonexistent/stale-orca'), false)
    assert.equal(
      probed[0],
      '/Users/alice/Applications/Orca Preview.app/Contents/Frameworks/Orca Helper.app/Contents/Resources/bin/orca'
    )
    assert.equal(probed[1], previewBin)
  }

  // Fallback to default /Applications/Orca.app when execPath is outside an .app bundle
  {
    const macDefault = '/Applications/Orca.app/Contents/Resources/bin/orca'
    const result = await runOrcaJson(['--version'], new AbortController().signal, 5000, {
      platform: 'darwin',
      execPath: '/usr/local/bin/node',
      env: {},
      existsSync: (p) => p === macDefault,
      execFileJson: async (bin) => {
        if (bin === 'orca') throw enoent(bin)
        return { ok: true, bin }
      }
    })
    assert.deepEqual(result, { ok: true, bin: macDefault })
  }

  // Real subprocess + POSIX #!/bin/sh smoke test on POSIX hosts only (Windows cannot exec #!/bin/sh or POSIX tmp paths)
  if (process.platform !== 'win32') {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')
    const prevBin = process.env.ORCA_BIN
    const prevCmd = process.env.ORCA_CLI_COMMAND
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cli-darwin-'))

    try {
      const bundleBinDir = path.join(tmpDir, 'Orca Preview.app', 'Contents', 'Resources', 'bin')
      const bundleRuntimeDir = path.join(
        tmpDir,
        'Orca Preview.app',
        'Contents',
        'Resources',
        'runtime',
        'bun-aot'
      )
      fs.mkdirSync(bundleBinDir, { recursive: true })
      fs.mkdirSync(bundleRuntimeDir, { recursive: true })
      const fakeCli = path.join(bundleBinDir, 'orca')
      fs.writeFileSync(fakeCli, '#!/bin/sh\necho \'{"ok":true,"via":"darwin-preview-bundle"}\'\n', {
        mode: 0o755
      })

      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      Object.defineProperty(process, 'execPath', {
        value: path.join(bundleRuntimeDir, 'orca-runtime'),
        configurable: true
      })
      delete process.env.ORCA_BIN
      process.env.ORCA_CLI_COMMAND = path.join(tmpDir, 'nonexistent-primary-orca')

      const payload = await runOrcaJson(['--version'], new AbortController().signal, 5000)
      assert.deepEqual(payload, { ok: true, via: 'darwin-preview-bundle' })
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
      if (originalExecPath) Object.defineProperty(process, 'execPath', originalExecPath)
      if (prevBin === undefined) delete process.env.ORCA_BIN
      else process.env.ORCA_BIN = prevBin
      if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = prevCmd
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
})

test('runOrcaJson on linux falls back to ancestor bundle but never probes /usr/bin/orca or /bin/orca', async () => {
  const enoent = (bin: string) => Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' })

  // Ancestor hit in /opt/orca
  const hitBin = '/opt/orca/resources/bin/orca'
  const okPayload = await runOrcaJson(['account', 'list', '--json'], new AbortController().signal, 5000, {
    platform: 'linux',
    execPath: '/opt/orca/resources/runtime/bun-aot/orca-runtime',
    env: {},
    existsSync: (p) => p === hitBin,
    execFileJson: async (bin) => {
      if (bin === 'orca') throw enoent(bin)
      return { ok: true, bin }
    }
  })
  assert.deepEqual(okPayload, { ok: true, bin: hitBin })

  // Even when execPath is under /usr/lib/orca (within 4 levels of /usr and /), never probe /usr/bin/orca or /bin/orca
  const probed: string[] = []
  let caughtCode: string | undefined
  try {
    await runOrcaJson(['account', 'list', '--json'], new AbortController().signal, 5000, {
      platform: 'linux',
      execPath: '/usr/lib/orca/runtime/orca-runtime',
      env: {},
      existsSync: (p) => {
        probed.push(p)
        return p === '/usr/bin/orca' || p === '/bin/orca'
      },
      execFileJson: async (bin) => {
        throw enoent(bin)
      }
    })
  } catch (err) {
    caughtCode = (err as { code?: string }).code
  }
  assert.equal(caughtCode, 'ENOENT')
  assert.equal(probed.includes('/usr/bin/orca'), false)
  assert.equal(probed.includes('/bin/orca'), false)
  assert.equal(probed.includes('/usr/resources/bin/orca'), false)
})

test('explicit ORCA_BIN pointing to nonexistent path never falls back to ORCA_CLI_COMMAND or host orca', async () => {
  // Cross-platform verification via injected deps
  {
    const probed: string[] = []
    let caughtCode: string | undefined
    try {
      await runOrcaJson(['--version'], new AbortController().signal, 5000, {
        platform: 'win32',
        execPath: String.raw`C:\Users\alice\AppData\Local\Programs\orca\resources\runtime\bun-aot\orca-runtime.exe`,
        env: {
          ORCA_BIN: String.raw`C:\nonexistent\explicit-orca.exe`,
          ORCA_CLI_COMMAND: String.raw`C:\valid\orca.exe`,
          ORCA_CLI_BIN_DIR: String.raw`C:\valid`
        },
        existsSync: (p) => {
          probed.push(p)
          return true
        },
        execFileJson: async (bin) => {
          throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' })
        }
      })
    } catch (err) {
      caughtCode = (err as { code?: string }).code
    }
    assert.equal(caughtCode, 'ENOENT')
    assert.equal(probed.length, 0)
  }

  // Real subprocess verification against host ORCA_CLI_COMMAND / host orca
  const prevBin = process.env.ORCA_BIN
  const prevCmd = process.env.ORCA_CLI_COMMAND
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cli-explicit-'))

  try {
    const validScript = path.join(tmpDir, 'orca')
    fs.writeFileSync(validScript, '#!/bin/sh\necho \'{"ok":true,"shouldNotRun":true}\'\n', {
      mode: 0o755
    })
    process.env.ORCA_BIN = path.join(tmpDir, 'does-not-exist-orca')
    process.env.ORCA_CLI_COMMAND = validScript

    let caughtCode: string | undefined
    try {
      await runOrcaJson(['--version'], new AbortController().signal, 5000)
    } catch (err) {
      caughtCode = (err as { code?: string }).code
    }
    assert.equal(caughtCode, 'ENOENT')
  } finally {
    if (prevBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevBin
    if (prevCmd === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCmd
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('restores default Windows APPDATA for child CLI when stripped while preserving explicit overrides', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const envKeys = ['ORCA_BIN', 'HOME', 'USERPROFILE', 'ORCA_USER_DATA_PATH', 'ELECTRON_RUN_AS_NODE']
  const savedEnv = new Map<string, string | undefined>()
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key])
  }
  const savedAppDataEntries = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'APPDATA')

  const childScript = [
    'if (!process.env.ORCA_USER_DATA_PATH && !process.env.APPDATA) process.exit(1);',
    'process.stdout.write(JSON.stringify({',
    '  ok: true,',
    '  appData: process.env.APPDATA ?? null,',
    '  userData: process.env.ORCA_USER_DATA_PATH ?? null',
    '}));'
  ].join(' ')

  const fakeHome = path.join(os.tmpdir(), 'orca-win-home-test')
  const expectedAppData = win32.join(fakeHome, 'AppData', 'Roaming')
  const customAppData = path.join(os.tmpdir(), 'orca-custom-appdata')
  const customUserData = path.join(os.tmpdir(), 'orca-custom-userdata')

  const runProbe = async () =>
    (await runOrcaJson(['-e', childScript], new AbortController().signal, 5000)) as {
      ok: boolean
      appData: string | null
      userData: string | null
    }

  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.ORCA_BIN = process.execPath
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE ?? '1'

    for (const [key] of savedAppDataEntries) {
      delete process.env[key]
    }
    delete process.env.ORCA_USER_DATA_PATH

    const fallback = await runProbe()
    assert.equal(fallback.ok, true)
    assert.equal(fallback.appData, expectedAppData)
    assert.equal(fallback.userData, null)

    process.env.APPDATA = customAppData
    const withAppData = await runProbe()
    assert.equal(withAppData.appData, customAppData)
    assert.equal(withAppData.userData, null)

    delete process.env.APPDATA
    process.env.ORCA_USER_DATA_PATH = customUserData
    const withUserData = await runProbe()
    assert.equal(withUserData.appData, null)
    assert.equal(withUserData.userData, customUserData)
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    for (const [key] of Object.entries(process.env)) {
      if (key.toUpperCase() === 'APPDATA') delete process.env[key]
    }
    for (const [key, value] of savedAppDataEntries) {
      if (value !== undefined) process.env[key] = value
    }
  }
})
