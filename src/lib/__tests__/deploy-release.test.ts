import { execFile } from 'child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir, userInfo } from 'os'
import { join, resolve } from 'path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const scriptPath = resolve(process.cwd(), 'scripts/deploy-release.sh')
const serviceTemplatePath = resolve(process.cwd(), 'deploy/systemd/qqbot.service.template')

interface Fixture {
  root: string
  deployRoot: string
  releaseRoot: string
  sharedData: string
  configPath: string
  memoryPath: string
  dbPath: string
  homeDir: string
  binDir: string
  currentLink: string
  restartScript: string
  restartLog: string
  systemctlLog: string
  sudoLog: string
  createRelease: (name: string) => string
}

interface DeployResult {
  code: number
  stdout: string
  stderr: string
}

interface RunOptions {
  fixture: Fixture
  releaseDir: string
  keepReleases?: number
  healthTimeout?: number
  useRestartCmd?: boolean
  systemdScope?: 'user' | 'system'
}

interface SystemctlCall {
  command: string
  xdgRuntimeDir: string
  dbusSessionBusAddress: string
}

let server: Server
let serverPort = 0
let healthStatus = 200
let tempRoots: string[] = []

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-deploy-release-'))
  tempRoots.push(root)

  const deployRoot = join(root, 'deploy')
  const releaseRoot = join(deployRoot, 'releases')
  const sharedData = join(deployRoot, 'shared', 'data')
  const configPath = join(sharedData, 'config.json')
  const memoryPath = join(sharedData, 'memories', 'u1', 'MEMORY.md')
  const dbPath = join(sharedData, 'napcat.db')
  const homeDir = join(root, 'home')
  const binDir = join(root, 'bin')
  const systemctlLog = join(root, 'systemctl.log')
  const sudoLog = join(root, 'sudo.log')

  mkdirSync(join(sharedData, 'memories', 'u1'), { recursive: true })
  mkdirSync(releaseRoot, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  writeFileSync(configPath, '{"fixture":"config-must-survive"}\n', 'utf8')
  writeFileSync(memoryPath, '# Memory\n\n- fixture memory must survive deploys\n', 'utf8')
  writeFileSync(dbPath, 'fixture-sqlite-placeholder', 'utf8')

  const currentLink = join(deployRoot, 'current')
  const restartLog = join(root, 'restart.log')
  const restartScript = join(root, 'mock-restart.sh')
  writeFileSync(
    restartScript,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'target="$(readlink "${TEST_CURRENT_LINK}")"',
      'printf \'%s\\n\' "${target}" >> "${TEST_RESTART_LOG}"',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 },
  )
  chmodSync(restartScript, 0o755)

  const systemctlScript = join(binDir, 'systemctl')
  writeFileSync(
    systemctlScript,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'printf \'%s\\t%s\\t%s\\n\' "$*" "${XDG_RUNTIME_DIR:-}" "${DBUS_SESSION_BUS_ADDRESS:-}" >> "${TEST_SYSTEMCTL_LOG}"',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 },
  )
  chmodSync(systemctlScript, 0o755)

  const sudoScript = join(binDir, 'sudo')
  writeFileSync(
    sudoScript,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'printf \'%s\\n\' "$*" >> "${TEST_SUDO_LOG}"',
      'exec "$@"',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 },
  )
  chmodSync(sudoScript, 0o755)

  const template = readFileSync(serviceTemplatePath, 'utf8')
  const createRelease = (name: string): string => {
    const releaseDir = join(releaseRoot, name)
    mkdirSync(join(releaseDir, '.next'), { recursive: true })
    mkdirSync(join(releaseDir, 'deploy', 'systemd'), { recursive: true })
    writeFileSync(join(releaseDir, '.next', 'BUILD_ID'), `build-${name}`, 'utf8')
    writeFileSync(join(releaseDir, 'package.json'), '{}', 'utf8')
    writeFileSync(join(releaseDir, 'deploy', 'systemd', 'qqbot.service.template'), template, 'utf8')
    return releaseDir
  }

  return {
    root,
    deployRoot,
    releaseRoot,
    sharedData,
    configPath,
    memoryPath,
    dbPath,
    homeDir,
    binDir,
    currentLink,
    restartScript,
    restartLog,
    systemctlLog,
    sudoLog,
    createRelease,
  }
}

function runDeploy(options: RunOptions): Promise<DeployResult> {
  const args = [
    scriptPath,
    '--deploy-root',
    options.fixture.deployRoot,
    '--release-dir',
    options.releaseDir,
    '--service-name',
    'qqbot',
    '--health-url',
    `http://127.0.0.1:${serverPort}/login`,
    '--keep-releases',
    String(options.keepReleases ?? 5),
    '--health-timeout',
    String(options.healthTimeout ?? 5),
  ]
  if (options.useRestartCmd ?? true) {
    args.push('--restart-cmd', options.fixture.restartScript)
  }
  if (options.systemdScope) {
    args.push('--systemd-scope', options.systemdScope)
  }

  return new Promise((resolveResult) => {
    execFile(
      'bash',
      args,
      {
        cwd: process.cwd(),
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: {
          PATH: `${options.fixture.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          HOME: options.fixture.homeDir,
          NODE_ENV: process.env.NODE_ENV ?? 'test',
          TEST_CURRENT_LINK: options.fixture.currentLink,
          TEST_RESTART_LOG: options.fixture.restartLog,
          TEST_SYSTEMCTL_LOG: options.fixture.systemctlLog,
          TEST_SUDO_LOG: options.fixture.sudoLog,
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolveResult({ code: 0, stdout, stderr })
          return
        }

        resolveResult({
          code: typeof error.code === 'number' ? error.code : 1,
          stdout,
          stderr: stderr || error.message,
        })
      },
    )
  })
}

function readRestartTargets(fixture: Fixture): string[] {
  if (!existsSync(fixture.restartLog)) return []
  return readFileSync(fixture.restartLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function readSystemctlCalls(fixture: Fixture): SystemctlCall[] {
  if (!existsSync(fixture.systemctlLog)) return []
  return readFileSync(fixture.systemctlLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [command = '', xdgRuntimeDir = '', dbusSessionBusAddress = ''] = line.split('\t')
      return { command, xdgRuntimeDir, dbusSessionBusAddress }
    })
}

function readSudoCalls(fixture: Fixture): string[] {
  if (!existsSync(fixture.sudoLog)) return []
  return readFileSync(fixture.sudoLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function userUnitPath(fixture: Fixture): string {
  return join(fixture.homeDir, '.config', 'systemd', 'user', 'qqbot.service')
}

describe('scripts/deploy-release.sh', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/login') {
        response.statusCode = healthStatus
        response.setHeader('Content-Type', 'text/plain; charset=utf-8')
        response.end(healthStatus === 200 ? 'ok' : 'unhealthy')
        return
      }

      response.statusCode = 404
      response.end('not found')
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => rejectListen(error)
      server.once('error', onError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError)
        resolveListen()
      })
    })

    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Mock HTTP server did not expose a TCP port')
    }
    serverPort = address.port
  })

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  })

  beforeEach(() => {
    healthStatus = 200
  })

  afterEach(() => {
    for (const root of tempRoots) {
      rmSync(root, { recursive: true, force: true })
    }
    tempRoots = []
  })

  it('首次发布成功并完整保留 shared/data 中的配置、记忆和数据库', async () => {
    const fixture = createFixture()
    const originalConfig = readFileSync(fixture.configPath, 'utf8')
    const originalMemory = readFileSync(fixture.memoryPath, 'utf8')
    const originalDb = readFileSync(fixture.dbPath, 'utf8')
    const releaseDir = fixture.createRelease('release-01')

    const result = await runDeploy({ fixture, releaseDir })

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(readlinkSync(fixture.currentLink)).toBe(releaseDir)
    expect(realpathSync(fixture.currentLink)).toBe(realpathSync(releaseDir))
    expect(realpathSync(join(releaseDir, 'data'))).toBe(realpathSync(fixture.sharedData))
    expect(readlinkSync(join(releaseDir, 'data'))).toBe(fixture.sharedData)
    expect(readFileSync(fixture.configPath, 'utf8')).toBe(originalConfig)
    expect(readFileSync(fixture.memoryPath, 'utf8')).toBe(originalMemory)
    expect(readFileSync(fixture.dbPath, 'utf8')).toBe(originalDb)
    expect(existsSync(join(fixture.sharedData, 'logs'))).toBe(true)
    expect(existsSync(join(fixture.sharedData, 'memories'))).toBe(true)
    expect(readRestartTargets(fixture)).toEqual([releaseDir])
  })

  it('scope=user 自动渲染用户级 unit，并通过 systemctl --user 启动且不调用 sudo', async () => {
    const fixture = createFixture()
    const releaseDir = fixture.createRelease('release-01')

    const result = await runDeploy({ fixture, releaseDir, useRestartCmd: false })

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(readlinkSync(fixture.currentLink)).toBe(releaseDir)

    const unit = readFileSync(userUnitPath(fixture), 'utf8')
    expect(unit).not.toMatch(/^User=/m)
    expect(unit).not.toMatch(/^Group=/m)
    expect(unit).toContain('Environment=PATH=/usr/local/bin:/usr/bin:/bin')
    expect(unit).toContain('Environment=NODE_ENV=production')
    expect(unit).toContain('Environment=TZ=Asia/Shanghai')
    expect(unit).toContain('Environment=PORT=8090')
    expect(unit).toContain(`WorkingDirectory=${fixture.deployRoot}/current`)
    expect(unit).toContain('ExecStart=/usr/local/bin/bun run start')
    expect(unit).not.toContain('start:prod')
    expect(unit).toContain('Restart=always')
    expect(unit).toContain('RestartSec=3')
    expect(unit).toContain('WantedBy=default.target')
    expect(unit).not.toContain('__DEPLOY_DIR__')
    expect(unit).not.toContain('__PORT__')

    const calls = readSystemctlCalls(fixture)
    expect(calls.map((call) => call.command)).toEqual([
      '--user daemon-reload',
      '--user enable qqbot.service',
      '--user restart qqbot.service',
    ])
    const uid = userInfo().uid
    for (const call of calls) {
      expect(call.xdgRuntimeDir).toBe(`/run/user/${uid}`)
      expect(call.dbusSessionBusAddress).toBe(`unix:path=/run/user/${uid}/bus`)
    }
    expect(readSudoCalls(fixture)).toEqual([])
  })

  it('scope=user 下 unit 内容未变化时不会重写文件', async () => {
    const fixture = createFixture()
    const v1 = fixture.createRelease('release-01')
    const first = await runDeploy({ fixture, releaseDir: v1, useRestartCmd: false })
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0)

    const unitPath = userUnitPath(fixture)
    chmodSync(unitPath, 0o600)
    const v2 = fixture.createRelease('release-02')
    const second = await runDeploy({ fixture, releaseDir: v2, useRestartCmd: false })

    expect(second.code, `${second.stdout}\n${second.stderr}`).toBe(0)
    expect(statSync(unitPath).mode & 0o777).toBe(0o600)
    expect(readSudoCalls(fixture)).toEqual([])
  })

  it('scope=user 健康检查失败回滚时通过 systemctl --user restart 重启旧版本', async () => {
    const fixture = createFixture()
    const v1 = fixture.createRelease('release-01')
    const first = await runDeploy({ fixture, releaseDir: v1, useRestartCmd: false })
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0)

    healthStatus = 503
    const v2 = fixture.createRelease('release-02')
    const second = await runDeploy({
      fixture,
      releaseDir: v2,
      useRestartCmd: false,
      healthTimeout: 1,
    })

    expect(second.code).not.toBe(0)
    expect(readlinkSync(fixture.currentLink)).toBe(v1)

    const commands = readSystemctlCalls(fixture).map((call) => call.command)
    expect(commands).toEqual([
      '--user daemon-reload',
      '--user enable qqbot.service',
      '--user restart qqbot.service',
      '--user daemon-reload',
      '--user enable qqbot.service',
      '--user restart qqbot.service',
      '--user restart qqbot.service',
    ])
    expect(readSudoCalls(fixture)).toEqual([])
  })

  it('scope=system 保持 sudo systemctl 重启兼容路径且不写入用户级 unit', async () => {
    const fixture = createFixture()
    const releaseDir = fixture.createRelease('release-01')

    const result = await runDeploy({
      fixture,
      releaseDir,
      useRestartCmd: false,
      systemdScope: 'system',
    })

    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(existsSync(userUnitPath(fixture))).toBe(false)
    expect(readSudoCalls(fixture)).toEqual(['systemctl restart qqbot'])
    expect(readSystemctlCalls(fixture).map((call) => call.command)).toEqual(['restart qqbot'])
  })

  it('二次发布健康检查失败时自动回滚 current 到 v1 并以非 0 退出', async () => {
    const fixture = createFixture()
    const v1 = fixture.createRelease('release-01')
    const first = await runDeploy({ fixture, releaseDir: v1 })
    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0)

    healthStatus = 503
    const v2 = fixture.createRelease('release-02')
    const second = await runDeploy({ fixture, releaseDir: v2, healthTimeout: 1 })

    expect(second.code).not.toBe(0)
    expect(readlinkSync(fixture.currentLink)).toBe(v1)
    expect(realpathSync(fixture.currentLink)).toBe(realpathSync(v1))
    expect(readRestartTargets(fixture)).toEqual([v1, v2, v1])
    expect(`${second.stdout}\n${second.stderr}`).toMatch(/发布失败/)
    expect(`${second.stdout}\n${second.stderr}`).toMatch(/回滚/)
    expect(readFileSync(fixture.configPath, 'utf8')).toContain('config-must-survive')
    expect(readFileSync(fixture.memoryPath, 'utf8')).toContain('fixture memory')
  })

  it('多次发布后只保留最近 keep_releases 个版本', async () => {
    const fixture = createFixture()
    const releaseNames = ['release-01', 'release-02', 'release-03', 'release-04', 'release-05']

    for (const name of releaseNames) {
      const releaseDir = fixture.createRelease(name)
      const result = await runDeploy({
        fixture,
        releaseDir,
        keepReleases: 3,
        healthTimeout: 5,
      })
      expect(result.code, `${name}\n${result.stdout}\n${result.stderr}`).toBe(0)
    }

    expect(readdirSync(fixture.releaseRoot).sort()).toEqual(['release-03', 'release-04', 'release-05'])
    const expectedCurrent = join(fixture.releaseRoot, 'release-05')
    expect(readlinkSync(fixture.currentLink)).toBe(expectedCurrent)
    expect(realpathSync(fixture.currentLink)).toBe(realpathSync(expectedCurrent))
    expect(readFileSync(fixture.configPath, 'utf8')).toContain('config-must-survive')
    expect(readFileSync(fixture.memoryPath, 'utf8')).toContain('fixture memory')
  })

  it('即使 keep_releases 为 1 也保留当前版本和上一个回滚版本', async () => {
    const fixture = createFixture()
    const v1 = fixture.createRelease('release-01')
    const v2 = fixture.createRelease('release-02')

    const first = await runDeploy({ fixture, releaseDir: v1, keepReleases: 1 })
    const second = await runDeploy({ fixture, releaseDir: v2, keepReleases: 1 })

    expect(first.code, `${first.stdout}\n${first.stderr}`).toBe(0)
    expect(second.code, `${second.stdout}\n${second.stderr}`).toBe(0)
    expect(readdirSync(fixture.releaseRoot).sort()).toEqual(['release-01', 'release-02'])
    expect(readlinkSync(fixture.currentLink)).toBe(v2)
  })
})
