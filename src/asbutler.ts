import { execFile } from 'child_process'
import { accessSync, constants } from 'fs'
import { homedir, userInfo } from 'os'
import { delimiter, join, posix, win32 } from 'path'

export const IS_WINDOWS = process.platform === 'win32'

/** Fallback only: used when the login-shell PATH cannot be resolved. ADR-0002 D4. */
export const SEARCH_DIRS = IS_WINDOWS
  ? [
    join(homedir(), '.local', 'bin'),
    join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs'),
  ]
  : [
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]

/** X_OK is a no-op on Windows, where being on PATH with a PATHEXT suffix is what counts. */
function isExecutable(p: string): boolean {
  try {
    accessSync(p, IS_WINDOWS ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * `asbutler` must become `asbutler.exe` on Windows; an explicit suffix is left alone.
 * `win` is a parameter so both branches are testable from either platform.
 */
export function executableNames(
  name: string,
  win = IS_WINDOWS,
  pathext = process.env.PATHEXT,
): string[] {
  if (!win) {
    return [name]
  }
  const exts = (pathext ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  if (exts.some(e => name.toLowerCase().endsWith(e.toLowerCase()))) {
    return [name]
  }
  return [...exts.map(e => name + e.toLowerCase()), name]
}

/** True when the value names a location rather than a bare command to look up on PATH. */
export function looksLikePath(value: string, win = IS_WINDOWS): boolean {
  return win
    ? win32.isAbsolute(value) || value.includes('\\') || value.includes('/')
    : posix.isAbsolute(value) || value.includes('/')
}

/**
 * Tabby on Windows guesses the cwd by regex-scraping terminal output, so text like Kiro's
 * "Learn more: https://…" yields `e:` (drive-relative, yet a real directory). A shell prompt
 * always carries an absolute path, so anything else is noise.
 */
export function isTrustedCwd(cwd: string, win = IS_WINDOWS): boolean {
  return !win || win32.isAbsolute(cwd)
}

/**
 * The directory in a PowerShell (`PS E:\Toys> `) or cmd (`E:\Toys>`) prompt line. Only the
 * shell prints these at the cursor, so unlike Tabby's scrape of all output an agent printing
 * a path cannot move it. Custom prompts (oh-my-posh, starship) don't match and return null.
 */
export function promptCwd(line: string | null): string | null {
  const m = /^(?:PS )?([A-Za-z]:\\[^<>:"|?*]*)>/.exec(line ?? '')
  return m ? m[1] : null
}

export function resolveBinary(configured: string, path: string): string | null {
  const expanded = configured.startsWith('~')
    ? join(homedir(), configured.slice(1))
    : configured
  if (looksLikePath(expanded)) {
    return executableNames(expanded).find(isExecutable) ?? null
  }
  for (const dir of path.split(delimiter).filter(Boolean)) {
    for (const name of executableNames(expanded)) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export interface AgentSession {
  id: string
  /** `v1`/`v2`/`v3` for Kiro, empty for single-store agents. Kiro reuses ids across stores. */
  store: string
  agent: string
  cwd: string
  profile: string
  orphan: boolean
  title: string
  messageCount: number
  fileSize: number
  sizeHuman: string
  modifiedAt: string
  locked: boolean
  /** argv that resumes this row, bare binary name; absent when the agent has none. asbutler#5 */
  resume?: string[]
  /** `messageCount` split up; a part the agent does not record is absent, not 0. */
  breakdown?: { user?: number, agent?: number, toolCalls?: number, thinking?: number }
  /** Model of the last reply, spelled as the agent spells it; absent when not recorded. asbutler#11 */
  model?: string
  /** Subagent sessions this one spawned; absent for agents that don't record them. asbutler#11 */
  subagents?: number
}

export interface RemoveResult {
  id: string
  deleted: boolean
  error?: string
}

/** Runs asbutler wherever the terminal actually is — this machine, or the host it is on. */
export interface Runner {
  remote: boolean
  where: string
  /** `timeoutMs` bounds a remote call only, where a dead connection would otherwise hang it. */
  run(argv: string[], timeoutMs?: number): Promise<string>
  /** Both streams as they came, for a command that explains a failure on stderr after printing to stdout. */
  exec(argv: string[], timeoutMs?: number): Promise<{ stdout: string, stderr: string }>
}

/**
 * Rows are identified by id **and** store: opening a Kiro v1 session copies it into v2
 * under the same id, so an id alone can name two different sessions.
 */
export function rowKey(s: { id: string, store: string }): string {
  return s.store ? `${s.id}:${s.store}` : s.id
}

/**
 * An id identifies a session only with its store *and* directory, so send both: asbutler
 * refuses an ambiguous id rather than guessing. `rm` on a Kiro v1 id still takes every
 * directory — kiro-cli ignores cwd there — so `--path` narrows the others, not that.
 */
export function targetArgs(s: { store: string, cwd?: string }): string[] {
  return [
    ...(s.store ? ['--store', s.store] : []),
    ...(s.cwd ? ['--path', s.cwd] : []),
  ]
}

/** Brackets the probe's output, so anything a profile prints around it is ignored. */
export const PATH_MARK = '__asbutler_path__'

/** Asks `-i -l` because PATH may be set in rc files (interactive) or profiles (login). */
export const PATH_PROBE = `printf %s ${PATH_MARK}; printf %s "$PATH"; printf %s ${PATH_MARK}`

export function extractMarked(stdout: string): string | null {
  const parts = stdout.split(PATH_MARK)
  return parts.length >= 3 && parts[1].trim() ? parts[1].trim() : null
}

/** One line to type into the user's shell; quotes only the args that need it, so it stays readable. */
export function resumeLine(s: { resume?: string[] }): string | null {
  if (!s.resume?.length) {
    return null
  }
  return s.resume.map(a => /^[A-Za-z0-9._\/:=@%+-]+$/.test(a) ? a : quoteArgv([a])).join(' ')
}

export function quoteArgv(argv: string[]): string {
  return argv.map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
}

export const MISSING_MARKER = '__asbutler_missing__'

/**
 * Presence is proved in stdout, not guessed from stderr: russh exposes no exit status,
 * and stderr wording is shell- and locale-dependent. `if` rather than `||`, so asbutler's
 * own non-zero exits are not mistaken for it being absent.
 */
export function remoteCommand(argv: string[], path: string | null = null): string {
  const env = path ? `export PATH=${quoteArgv([path])}; ` : ''
  return `${env}if command -v asbutler >/dev/null 2>&1; then ${quoteArgv(argv)}; ` +
    `else echo ${MISSING_MARKER}; fi`
}

/** Shared by both transports so a missing binary reads the same either way. */
export function interpretOutput(stdout: string, stderr: string, where: string): string {
  if (stdout.includes(MISSING_MARKER) || /not found|No such file/i.test(stderr)) {
    throw new Error(`asbutler is not installed on ${where}`)
  }
  if (!stdout.trim()) {
    throw new Error(stderr.trim() || `asbutler on ${where} produced no output`)
  }
  return stdout
}

/**
 * Execs over Tabby's already-authenticated russh connection, so there is no second
 * login and no key prompt. Reads until eof/close, since exec has no other end marker.
 */
export function execOverSsh(
  client: any,
  command: string,
  where: string,
  timeoutMs = 10000,
): Promise<{ stdout: string, stderr: string }> {
  return new Promise(async (resolve, reject) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let channel: any
    let done = false

    const finish = (failure?: Error) => {
      if (done) {
        return
      }
      done = true
      clearTimeout(timer)
      channel?.close?.()?.catch?.(() => {})
      failure
        ? reject(failure)
        : resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    }

    // Armed before opening the channel: a hang in activation left this pending forever.
    const timer = setTimeout(
      () => finish(new Error(`${where} did not respond within ${timeoutMs / 1000}s`)),
      timeoutMs,
    )

    try {
      channel = await client.activateChannel(await client.openSessionChannel())
      channel.data$?.subscribe((d: any) => out.push(Buffer.from(d)))
      channel.extendedData$?.subscribe((d: any) => err.push(Buffer.from(d?.data ?? d)))
      channel.eof$?.subscribe(() => finish())
      channel.closed$?.subscribe(() => finish())
      await channel.requestExec(command)
    } catch (e: any) {
      finish(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

let localPath: Promise<string | null> | null = null

/**
 * The user's login-shell PATH on this machine, resolved once; null if the shell misbehaves.
 * Skipped on Windows: there is no launchd stripping the environment, so the process already
 * has the user's PATH, and `$SHELL -i -l -c` has no meaning there.
 */
export function loginPath(timeoutMs = 10000): Promise<string | null> {
  if (IS_WINDOWS) {
    return Promise.resolve(null)
  }
  localPath ??= new Promise(resolve => {
    const shell = process.env.SHELL || userInfo().shell || '/bin/zsh'
    const child = execFile(shell, ['-i', '-l', '-c', PATH_PROBE], { timeout: timeoutMs }, (_, stdout) =>
      resolve(extractMarked(String(stdout ?? ''))))
    child.stdin?.end()
  })
  return localPath
}

const remotePaths = new WeakMap<object, Promise<string | null>>()

/** Same probe on the remote host, resolved once per SSH connection. */
export function remoteLoginPath(client: any, where: string): Promise<string | null> {
  let cached = remotePaths.get(client)
  if (!cached) {
    const probe = `"\${SHELL:-/bin/sh}" -i -l -c ${quoteArgv([PATH_PROBE])} </dev/null`
    cached = execOverSsh(client, probe, where)
      .then(({ stdout }) => extractMarked(stdout))
      .catch(() => null)
    remotePaths.set(client, cached)
  }
  return cached
}

/** Login-shell PATH first, then the fallback dirs, then whatever Tabby inherited; deduped. */
export async function childPath(): Promise<string> {
  const split = (p: string | null | undefined) => (p ?? '').split(delimiter).filter(Boolean)
  return [...new Set([...split(await loginPath()), ...SEARCH_DIRS, ...split(process.env.PATH)])]
    .join(delimiter)
}

/** Local runner; `rm` exits non-zero but still prints why, so stdout wins when present. */
export function localRunner(bin: string, path: string): Runner {
  const exec: Runner['exec'] = argv => new Promise((resolve, reject) => {
    const options = { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PATH: path } }
    execFile(bin, argv, options, (err, stdout, stderr) =>
      err && !stdout && !stderr ? reject(err) : resolve({ stdout, stderr }))
  })
  return {
    remote: false,
    where: 'this machine',
    exec,
    run: async argv => {
      const { stdout, stderr } = await exec(argv)
      if (!stdout) {
        throw new Error(stderr.trim() || 'asbutler produced no output')
      }
      return stdout
    },
  }
}

/** Bare `asbutler`, found via the remote login PATH; agentSessions.binary is a local path. */
export function remoteRunner(client: any, host: string): Runner {
  const exec: Runner['exec'] = async (argv, timeoutMs) => {
    const path = await remoteLoginPath(client, host)
    return execOverSsh(client, remoteCommand(['asbutler', ...argv], path), host, timeoutMs)
  }
  return {
    remote: true,
    where: host,
    exec,
    run: async (argv, timeoutMs) => {
      const { stdout, stderr } = await exec(argv, timeoutMs)
      return interpretOutput(stdout, stderr, host)
    },
  }
}

export interface AsbutlerVersion {
  current: string
  /** A newer release and its page. asbutler looks at most once a day, and says nothing when it cannot. */
  latest?: string
  url?: string
}

export function parseVersion(stdout: string): AsbutlerVersion | null {
  const current = /^asbutler v?(\d\S*)/m.exec(stdout)
  const newer = /available: v?(\d\S*)\s+(https:\/\/github\.com\/\S+)/.exec(stdout)
  return current && { current: current[1], ...newer && { latest: newer[1], url: newer[2] } }
}

export async function asbutlerVersion(runner: Runner): Promise<AsbutlerVersion | null> {
  return parseVersion(await runner.run(['version']))
}

/** asbutler gives its own download 5 minutes. Asked again afterwards, since no exit status reaches us over SSH. */
export async function updateAsbutler(runner: Runner, from: string): Promise<AsbutlerVersion> {
  const { stderr } = await runner.exec(['update'], 330_000)
  const now = await asbutlerVersion(runner)
  if (!now || now.current === from) {
    throw new Error(stderr.trim().replace(/^update: /, '') || 'asbutler did not say why')
  }
  return now
}

/** asbutler owns session parsing; `--path` must narrow before it enriches. ADR-0002 D1/D2. */
export async function listSessions(runner: Runner, cwd: string): Promise<AgentSession[]> {
  const stdout = await runner.run(['list', '--path', cwd])
  try {
    return JSON.parse(stdout).sessions ?? []
  } catch {
    throw new Error(
      `asbutler on ${runner.where} returned non-JSON output — needs asbutler >= 0.8.7`,
    )
  }
}

/**
 * `rename` returns one object, not an array, printed even when it exits non-zero — the `error`
 * field says why. Writes the title into the agent's own metadata.
 */
export async function renameSession(
  runner: Runner,
  s: { id: string, store: string, cwd?: string },
  title: string,
): Promise<void> {
  const stdout = await runner.run(['rename', s.id, title, ...targetArgs(s)])
  let result: { error?: string }
  try {
    result = JSON.parse(stdout)
  } catch {
    throw new Error(`asbutler rename on ${runner.where} returned non-JSON output`)
  }
  if (result.error) {
    throw new Error(result.error)
  }
}

/**
 * Short ids for display. A plain 8-char prefix stopped discriminating: Kiro v3 ids are
 * `cli_<uuid>_<suffix>` differing only at the end, and Codex's are time-ordered. So a
 * colliding group shows the 8 chars after its own longest common prefix instead.
 */
export function shortIds(ids: string[], width = 8): Map<string, string> {
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const head = id.slice(0, width)
    groups.set(head, [...(groups.get(head) ?? []), id])
  }
  const out = new Map<string, string>()
  for (const [head, group] of groups) {
    if (group.length === 1) {
      out.set(group[0], head)
      continue
    }
    const skip = commonPrefixLength(group)
    for (const id of group) {
      out.set(id, id.slice(skip, skip + width) || head)
    }
  }
  return out
}

function commonPrefixLength(values: string[]): number {
  let i = 0
  while (values.every(v => i < v.length && v[i] === values[0][i])) {
    i++
  }
  return i
}

/** asbutler synthesises this for a session with no title of its own; never commit it back. */
export function isPlaceholderTitle(session: { id: string, title: string }): boolean {
  return session.title === `(untitled · ${session.id.slice(0, 8)})`
}

/**
 * One call per store, because `--store` applies to the whole invocation. Ids without a
 * store go together; asbutler errors on an ambiguous id rather than deleting a coin flip.
 */
export async function removeSessions(
  runner: Runner,
  targets: { id: string, store: string, cwd?: string }[],
  allWithId = false,
): Promise<RemoveResult[]> {
  // Grouped by store *and* cwd, because both flags apply to the whole invocation.
  const groups = new Map<string, { store: string, cwd?: string, ids: string[] }>()
  for (const t of targets) {
    const key = `${t.store}\u0000${t.cwd ?? ''}`
    const g = groups.get(key) ?? { store: t.store, cwd: t.cwd, ids: [] }
    g.ids.push(t.id)
    groups.set(key, g)
  }
  const results: RemoveResult[] = []
  for (const { store, cwd, ids } of groups.values()) {
    results.push(...await removeOneStore(runner, ids, { store, cwd }, allWithId))
  }
  return results
}

/** asbutler's own limit for one agent CLI call; Kiro v3 takes about 5s per session, one after another. */
const REMOVE_MS = 60_000

/** asbutler's refusal when one Kiro v1 id names conversations in several cwds; they can only go together. */
export function needsAllWithId(error: string | undefined): boolean {
  return !!error?.includes('--all-with-id')
}

async function removeOneStore(
  runner: Runner,
  ids: string[],
  target: { store: string, cwd?: string },
  allWithId: boolean,
): Promise<RemoveResult[]> {
  const argv = ['rm', ...ids, ...targetArgs(target), ...(allWithId ? ['--all-with-id'] : [])]
  let stdout: string
  try {
    stdout = await runner.run(argv, REMOVE_MS * ids.length)
  } catch (e: any) {
    // The refusal may arrive as a failed run instead of a JSON result; treat it as a per-id answer.
    if (!needsAllWithId(e?.message)) {
      throw e
    }
    return ids.map(id => ({ id, deleted: false, error: String(e.message) }))
  }
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`asbutler rm on ${runner.where} returned non-JSON output`)
  }
}

/** Only for summing a batch; single rows use asbutler's own sizeHuman. */
export function humanSize(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`
}

/** The last thing the user asked and the agent's last words on it; either is absent when the turn has none. */
/** `at` is missing where the agent records no time per message, as in Kiro v2. */
export interface Said { text: string, at?: string }
export interface LastTurn { user?: Said, agent?: Said }

/** Reads one session's file, so it runs for a single expanded card, never per row. */
export async function showLastTurn(
  runner: Runner,
  s: { id: string, store: string, cwd?: string },
): Promise<LastTurn> {
  const stdout = await runner.run(['show', s.id, '--tail', '1', ...targetArgs(s)])
  try {
    return lastTurnOf(JSON.parse(stdout))
  } catch {
    throw new Error(`asbutler show on ${runner.where} returned non-JSON output`)
  }
}

/** The session was deleted elsewhere since the list was read. */
export function isGone(error: string | undefined): boolean {
  return !!error?.includes('no session with id')
}

export function lastTurnOf(shown: { turns?: { messages?: { role: string, text?: string, at?: string }[] }[] }): LastTurn {
  const messages = (shown.turns?.[shown.turns.length - 1]?.messages ?? [])
    .map(m => ({ role: m.role, said: { text: m.text?.trim() ?? '', at: m.at } }))
    .filter(m => m.said.text)
  const agent = messages.filter(m => m.role !== 'user')
  return {
    user: messages.find(m => m.role === 'user')?.said,
    agent: agent[agent.length - 1]?.said,
  }
}

/** One paragraph without the Markdown marks that only add noise at card size. */
export function plainText(text: string): string {
  return text
    .replace(/^\s*(#{1,6}\s+|```.*$|[-=|:\s]{3,}$)/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600)
}

export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000)
  if (minutes < 1) {
    return 'just now'
  }
  const units: [number, string][] = [[525600, 'y'], [43200, 'mo'], [1440, 'd'], [60, 'h'], [1, 'm']]
  const [size, unit] = units.find(([n]) => minutes >= n)!
  return `${Math.floor(minutes / size)}${unit} ago`
}

/** Without the vendor, which the agent's icon already tells: `openai.gpt-6` and `claude-opus-5-5` lead with it. */
export function shortModel(model: string): string {
  return model.replace(/^(?:[a-z]+\.)*(?:claude-)?(?=.)/, '')
}

export type SortKey = 'updated' | 'messages' | 'size'

/** Parse, don't string-compare: modifiedAt carries a numeric offset, so lexical order breaks across offsets. */
export function sortSessions<T extends AgentSession>(sessions: T[], by: SortKey): T[] {
  const value = (s: AgentSession) =>
    by === 'messages' ? s.messageCount : by === 'size' ? s.fileSize : Date.parse(s.modifiedAt)
  return [...sessions].sort((a, b) => value(b) - value(a))
}

/**
 * Names a directory on a machine. The sidebar follows every tab, and two SSH hosts often share a
 * path such as /home/ubuntu; keyed on the path alone, one host's rows would pass for the other's.
 */
export function placeKey(cwd: string, sshProfile?: { options?: { user?: string, host?: string, port?: number } }): string {
  const o = sshProfile?.options
  return `${sshProfile ? `${o?.user ?? ''}@${o?.host ?? ''}:${o?.port ?? ''}` : 'local'}\u0000${cwd}`
}

/** `~/repos/` + `name`, so the part that identifies the directory can stand out and survive clipping. */
export function splitCwd(cwd: string, home = ''): [string, string] {
  const inHome = home && (cwd === home || cwd.startsWith(home + '/') || cwd.startsWith(home + '\\'))
  const shown = inHome ? '~' + cwd.slice(home.length) : cwd
  const cut = Math.max(shown.lastIndexOf('/'), shown.lastIndexOf('\\')) + 1
  return cut < shown.length ? [shown.slice(0, cut), shown.slice(cut)] : ['', shown]
}
