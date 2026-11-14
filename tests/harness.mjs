// Shared launcher for headless checks: starts the built app through the __swyr test hook.
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(repo, 'package.json'))
const { _electron } = require('playwright')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * The Electron binary test runs start: a copy-on-write clone of node_modules' Electron.app whose Info.plist says
 * LSUIElement, so macOS starts it without a Dock icon and without activating it, before any of swyr's code runs
 * (the test hook then makes it a "prohibited" app that can never activate). Cached per Electron build.
 */
export function testElectron() {
  const src = path.join(repo, 'node_modules/electron/dist/Electron.app')
  const exe = path.join(src, 'Contents/MacOS/Electron')
  if (process.platform !== 'darwin') return require('electron')
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules/electron/package.json'), 'utf8')).version
  const dir = path.join(os.tmpdir(), 'swyr-test-electron', `${version}-${Math.round(fs.statSync(exe).mtimeMs)}`)
  const bin = path.join(dir, 'Electron.app/Contents/MacOS/Electron')
  if (fs.existsSync(path.join(dir, 'ready'))) return bin
  const tmp = `${dir}.${process.pid}`
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.mkdirSync(tmp, { recursive: true })
  try {
    execFileSync('cp', ['-c', '-R', src, tmp]) // an APFS clone: no extra disk space
  } catch {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.mkdirSync(tmp, { recursive: true })
    execFileSync('cp', ['-R', src, tmp])
  }
  execFileSync('plutil', ['-replace', 'LSUIElement', '-bool', 'YES', path.join(tmp, 'Electron.app/Contents/Info.plist')])
  fs.writeFileSync(path.join(tmp, 'ready'), version + '\n')
  try {
    fs.renameSync(tmp, dir)
  } catch {
    fs.rmSync(tmp, { recursive: true, force: true }) // another run made it first
  }
  return bin
}

export async function launch({ userData, log, onboarding = false } = {}) {
  const dir = userData ?? fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-test-'))
  const app = await _electron.launch({
    executablePath: testElectron(),
    args: [path.join(repo, 'out/main/index.js')],
    // round 3c: suites written before onboarding start past it unless they ask for it
    env: { ...process.env, SWYR_TEST: '1', SWYR_USER_DATA: dir, ...(onboarding ? {} : { SWYR_SKIP_ONBOARDING: '1' }) },
    timeout: 60000
  })
  if (log) {
    app.process().stdout?.on('data', (d) => process.stdout.write('[main] ' + d))
    app.process().stderr?.on('data', (d) => process.stdout.write('[main:err] ' + d))
  }
  const withTimeout = (p, ms, label) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + label)), ms))])
  const api = {
    app,
    userData: dir,
    state: () => withTimeout(app.evaluate(() => globalThis.__swyr?.getState() ?? null), 10000, 'getState'),
    dispatch: (command, payload) =>
      withTimeout(app.evaluate((_e, [c, p]) => globalThis.__swyr.dispatch(c, p), [command, payload]), 15000, command),
    capture: (file) => withTimeout(app.evaluate((_e, f) => globalThis.__swyr.capture(f), file), 20000, 'capture'),
    waitIdle: () => withTimeout(app.evaluate(() => globalThis.__swyr.waitIdle()), 35000, 'waitIdle'),
    async waitFor(pred, label, ms = 30000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const s = await api.state()
        if (s && pred(s)) return s
        await sleep(250)
      }
      throw new Error('timeout waiting for ' + label)
    },
    close: () => withTimeout(app.close(), 15000, 'close').catch(() => app.process().kill('SIGKILL'))
  }
  return api
}
