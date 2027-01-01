import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let server: ChildProcess | undefined
let baseUrl = ''
let serverOutput = ''

async function reservePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolveListen, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolveListen)
  })
  const address = probe.address()
  if (!address || typeof address === 'string') throw new Error('Could not reserve a test port.')
  await new Promise<void>((resolveClose, reject) => {
    probe.close((error) => error ? reject(error) : resolveClose())
  })
  return address.port
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init)
}

before(async () => {
  const port = await reservePort()
  baseUrl = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      MONGODB_URI: '',
      CLIENT_ORIGINS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout?.on('data', (chunk: Buffer) => { serverOutput += chunk.toString() })
  server.stderr?.on('data', (chunk: Buffer) => { serverOutput += chunk.toString() })

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Test server exited early.\n${serverOutput}`)
    try {
      const response = await request('/api/health')
      if (response.ok) return
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
    }
  }
  throw new Error(`Test server did not become ready.\n${serverOutput}`)
})

after(() => {
  if (server && server.exitCode === null) server.kill()
})

test('login requires a registered account and protected board APIs reject guests', async () => {
  const email = `guest-boundary-${randomUUID()}@example.test`
  const password = `${randomUUID()}Aa1!`
  const jsonHeaders = { 'Content-Type': 'application/json' }

  const unknownLogin = await request('/api/auth/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ email, password }),
  })
  assert.equal(unknownLogin.status, 401)

  const registration = await request('/api/auth/register', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ email, password }),
  })
  assert.equal(registration.status, 201, 'failed login must not have created an account')
  const registered = await registration.json() as { token: string; user: { id: string; email: string } }
  assert.equal(registered.user.email, email)

  const login = await request('/api/auth/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ email, password }),
  })
  assert.equal(login.status, 200)
  const authenticated = await login.json() as { token: string; user: { id: string; email: string } }
  assert.equal(authenticated.user.id, registered.user.id)

  const guestBoardList = await request('/api/boards')
  assert.equal(guestBoardList.status, 401)

  const guestCreate = await request('/api/boards', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ name: 'Guest board', domain: 'Product' }),
  })
  assert.equal(guestCreate.status, 401)

  const guestJoin = await request('/api/boards/join', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ boardId: randomUUID() }),
  })
  assert.equal(guestJoin.status, 401)

  const registeredBoardList = await request('/api/boards', {
    headers: { Authorization: `Bearer ${authenticated.token}` },
  })
  assert.equal(registeredBoardList.status, 200)
  const boardList = await registeredBoardList.json() as { boards: unknown[] }
  assert.deepEqual(boardList.boards, [])
})
