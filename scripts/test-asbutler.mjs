// Unit tests for the asbutler layer. Possible only because it no longer imports Angular.
import { execFileSync } from 'child_process'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import assert from 'assert'

const out = mkdtempSync(join(tmpdir(), 'asb-test-'))
execFileSync('./node_modules/typescript/bin/tsc', [
  'src/asbutler.ts', 'src/agentStatus.ts', '--outDir', out,
  '--target', 'es2020', '--module', 'commonjs', '--skipLibCheck',
], { stdio: 'inherit' })

const asb = await import(join(out, 'asbutler.js'))
const status = await import(join(out, 'agentStatus.js'))
let passed = 0
// await, or an async body's assertion becomes an unhandled rejection instead of a failure.
const check = async (name, fn) => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}
const throws = (fn, re, name) => check(name, () => assert.throws(fn, re))

await check('quoteArgv quotes plainly', () =>
  assert.strictEqual(asb.quoteArgv(['list', '--path', '/a b']), `'list' '--path' '/a b'`))

await check('quoteArgv survives an embedded single quote', () => {
  // A path like /tmp/it's must not break out of the quoting and inject shell.
  const cmd = asb.quoteArgv([`/tmp/it's`])
  assert.ok(!/[^\\]';/.test(cmd), cmd)
  const echoed = execFileSync('sh', ['-c', `printf %s ${cmd}`]).toString()
  assert.strictEqual(echoed, `/tmp/it's`)
})

await check('remoteCommand probes with command -v and an if, not ||', () => {
  const cmd = asb.remoteCommand(['list'])
  assert.ok(cmd.startsWith('if command -v asbutler'), cmd)
  assert.ok(!cmd.includes('||'), 'must not use ||: a non-zero exit is not absence')
  assert.ok(cmd.includes(asb.MISSING_MARKER))
})

await check('interpretOutput passes real output through', () =>
  assert.strictEqual(asb.interpretOutput('{"sessions":[]}', '', 'h'), '{"sessions":[]}'))

await throws(() => asb.interpretOutput(asb.MISSING_MARKER + '\n', '', 'devclient'),
  /not installed on devclient/, 'interpretOutput detects the marker')

await throws(() => asb.interpretOutput('', 'bash: asbutler: command not found', 'sbox'),
  /not installed on sbox/, 'interpretOutput falls back to stderr wording')

await throws(() => asb.interpretOutput('', '', 'sbox'),
  /produced no output/, 'interpretOutput reports empty output')

await check('humanSize crosses units correctly', () => {
  assert.strictEqual(asb.humanSize(0), '0 B')
  assert.strictEqual(asb.humanSize(1023), '1023 B')
  assert.strictEqual(asb.humanSize(1024), '1.0 KiB')
  assert.strictEqual(asb.humanSize(17060063), '16.3 MiB')
})

const fake = (stdout) => ({ remote: true, where: 'h', run: async () => stdout })

await check('listSessions narrows with --path', async () => {
  let seen
  await asb.listSessions({ remote: false, where: 'h', run: async a => { seen = a; return '{"sessions":[]}' } }, '/x')
  assert.deepStrictEqual(seen, ['list', '--path', '/x'])
})

await check('listSessions tolerates a missing sessions key', async () =>
  assert.deepStrictEqual(await asb.listSessions(fake('{}'), '/x'), []))

await assert.rejects(() => asb.listSessions(fake('not json'), '/x'), /non-JSON/)
console.log('  ok  listSessions rejects non-JSON')
passed++

await check('removeSessions passes every id in one call', async () => {
  let seen
  await asb.removeSessions({ remote: false, where: 'h', run: async a => { seen = a; return '[]' } },
    [{ id: 'a', store: '' }, { id: 'b', store: '' }])
  assert.deepStrictEqual(seen, ['rm', 'a', 'b'])
})

await check('renameSession sends store and cwd so an ambiguous id is not guessed', async () => {
  let seen
  const runner = { remote: false, where: 'h', run: async a => { seen = a; return '{"id":"x","title":"t"}' } }
  await asb.renameSession(runner, { id: 'x', store: 'v2', cwd: '/a b' }, 't')
  assert.deepStrictEqual(seen, ['rename', 'x', 't', '--store', 'v2', '--path', '/a b'])
  await asb.renameSession(runner, { id: 'x', store: '' }, 't')
  assert.deepStrictEqual(seen, ['rename', 'x', 't'], 'single-store agents send no --store')
})

await check('rowKey separates the same id in different stores', () => {
  assert.notStrictEqual(asb.rowKey({ id: 'x', store: 'v1' }), asb.rowKey({ id: 'x', store: 'v2' }))
  assert.strictEqual(asb.rowKey({ id: 'x', store: '' }), 'x')
})

await check('removeSessions groups one call per store', async () => {
  const calls = []
  const runner = { remote: false, where: 'h', run: async a => { calls.push(a); return '[]' } }
  await asb.removeSessions(runner, [
    { id: 'a', store: 'v2' }, { id: 'b', store: 'v1' }, { id: 'c', store: 'v2' },
  ])
  // --store applies to the whole invocation, so mixed stores cannot share one call.
  assert.deepStrictEqual(calls, [['rm', 'a', 'c', '--store', 'v2'], ['rm', 'b', '--store', 'v1']])
})

await check('removeSessions groups by cwd too, since --path is per invocation', async () => {
  const calls = []
  const runner = { remote: false, where: 'h', run: async a => { calls.push(a); return '[]' } }
  await asb.removeSessions(runner, [
    { id: 'a', store: 'v2', cwd: '/x' }, { id: 'b', store: 'v2', cwd: '/y' },
    { id: 'c', store: 'v2', cwd: '/x' },
  ])
  assert.deepStrictEqual(calls, [
    ['rm', 'a', 'c', '--store', 'v2', '--path', '/x'],
    ['rm', 'b', '--store', 'v2', '--path', '/y'],
  ])
})

await check('targetArgs omits what it does not have', () => {
  assert.deepStrictEqual(asb.targetArgs({ store: '', cwd: '/x' }), ['--path', '/x'])
  assert.deepStrictEqual(asb.targetArgs({ store: 'v3' }), ['--store', 'v3'])
  assert.deepStrictEqual(asb.targetArgs({ store: '' }), [])
})

// rename prints its JSON even on failure, and the error field is what says so.
await assert.rejects(
  () => asb.renameSession(fake('{"id":"x","title":"t","error":"no session with id \\"x\\""}'), { id: 'x', store: '' }, 't'),
  /no session with id/)
console.log('  ok  renameSession surfaces the error field')
passed++

await check('isPlaceholderTitle matches only the synthesised form', () => {
  const id = 'e9545db7-0b50-4140-a359-c18981a51d5e'
  assert.ok(asb.isPlaceholderTitle({ id, title: '(untitled · e9545db7)' }))
  assert.ok(!asb.isPlaceholderTitle({ id, title: 'a real title' }))
  // A different id's placeholder is somebody's real title as far as this session knows.
  assert.ok(!asb.isPlaceholderTitle({ id, title: '(untitled · deadbeef)' }))
})

await check('extractMarked ignores whatever a profile prints around the probe', () => {
  const m = asb.PATH_MARK
  assert.strictEqual(asb.extractMarked(`Welcome!\nconda init…\n${m}/a:/b${m}\nbye`), '/a:/b')
  assert.strictEqual(asb.extractMarked('no marks here'), null)
  assert.strictEqual(asb.extractMarked(`${m}${m}`), null, 'empty PATH is not a result')
})

await check('remoteCommand pins a resolved PATH before probing, quoted', () => {
  const cmd = asb.remoteCommand(['asbutler', 'list'], "/home/u/.local/bin:/it's/bin")
  assert.ok(cmd.indexOf('export PATH=') < cmd.indexOf('command -v'), cmd)
  const echoed = execFileSync('sh', ['-c', cmd.split(';')[0] + '; printf %s "$PATH"']).toString()
  assert.strictEqual(echoed, "/home/u/.local/bin:/it's/bin")
  assert.ok(!asb.remoteCommand(['x']).includes('export PATH'), 'no prefix when unresolved')
})

await check('loginPath recovers the real PATH from a launchd-minimal environment', () => {
  // Tabby's own env: launchd hands GUI apps only these four directories.
  const script = `import(${JSON.stringify(join(out, 'asbutler.js'))}).then(m => m.loginPath()).then(p => process.stdout.write(p ?? ''))`
  const resolved = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { HOME: process.env.HOME, SHELL: process.env.SHELL, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  }).toString()
  // Baseline from the same clean env: this test may itself run inside a terminal that injected extra dirs.
  const real = execFileSync(process.env.SHELL, ['-ilc', 'printf %s "$PATH"'], {
    env: { HOME: process.env.HOME, SHELL: process.env.SHELL, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString()
  assert.ok(resolved.split(':').length > 4, `resolved only: ${resolved}`)
  assert.deepStrictEqual(resolved.split(':'), real.split(':'))
})

await check('childPath leads with the login PATH, keeps the fallbacks, has no duplicates', async () => {
  const p = (await asb.childPath()).split(':')
  const login = (await asb.loginPath()).split(':')
  assert.deepStrictEqual(p.slice(0, new Set(login).size), [...new Set(login)])
  assert.ok(asb.SEARCH_DIRS.every(d => p.includes(d)))
  assert.strictEqual(new Set(p).size, p.length)
})

await check('resumeLine uses asbutler argv verbatim, absent means no resume', () => {
  const r = ['kiro-cli', 'chat', '--resume-id', '8c4f0f8b-26eb-42f8-b4b9-c9b443daf872', '--agent-engine', 'v1']
  assert.strictEqual(asb.resumeLine({ resume: r }), r.join(' '), 'plain args stay unquoted')
  assert.strictEqual(asb.resumeLine({}), null)
  assert.strictEqual(asb.resumeLine({ resume: [] }), null)
})

await check('resumeLine quotes anything a shell would reinterpret', () => {
  const nasty = ['echo', "it's", 'a b', '$(touch /tmp/x)', '`id`']
  const line = asb.resumeLine({ resume: nasty })
  const out = execFileSync('sh', ['-c', `printf '%s\\n' ${line.slice('echo '.length)}`]).toString().trimEnd().split('\n')
  assert.deepStrictEqual(out, nasty.slice(1))
})

const refusal = 'id matches more than one session: "x" names 2 different conversations in the v1 store (/a, /b), and Kiro deletes by id — they can only go together; pass --all-with-id to confirm'

await check('removeSessions appends --all-with-id only when asked', async () => {
  const calls = []
  const runner = { remote: false, where: 'h', run: async a => { calls.push(a); return '[]' } }
  await asb.removeSessions(runner, [{ id: 'x', store: 'v1' }])
  await asb.removeSessions(runner, [{ id: 'x', store: 'v1' }], true)
  assert.deepStrictEqual(calls, [['rm', 'x', '--store', 'v1'], ['rm', 'x', '--store', 'v1', '--all-with-id']])
})

await check('the refusal is recognised as a JSON result', async () => {
  const r = await asb.removeSessions(fake(JSON.stringify([{ id: 'x', deleted: false, error: refusal }])), [{ id: 'x', store: 'v1' }])
  assert.ok(asb.needsAllWithId(r[0].error))
})

await check('the refusal is recognised as a failed run, other failures still throw', async () => {
  const failing = msg => ({ remote: false, where: 'h', run: async () => { throw new Error(msg) } })
  const r = await asb.removeSessions(failing(refusal), [{ id: 'x', store: 'v1' }, { id: 'y', store: 'v1' }])
  assert.deepStrictEqual(r.map(x => [x.id, x.deleted, asb.needsAllWithId(x.error)]), [['x', false, true], ['y', false, true]])
  await assert.rejects(() => asb.removeSessions(failing('disk on fire'), [{ id: 'x', store: 'v1' }]), /disk on fire/)
})

await check('executableNames appends PATHEXT on Windows only', () => {
  assert.deepStrictEqual(asb.executableNames('asbutler', false), ['asbutler'])
  const win = asb.executableNames('asbutler', true, '.COM;.EXE;.CMD')
  assert.deepStrictEqual(win, ['asbutler.com', 'asbutler.exe', 'asbutler.cmd', 'asbutler'])
  // An explicit suffix is already a full name; do not build asbutler.exe.exe.
  assert.deepStrictEqual(asb.executableNames('asbutler.exe', true, '.EXE'), ['asbutler.exe'])
  assert.deepStrictEqual(asb.executableNames('ASBUTLER.EXE', true, '.exe'), ['ASBUTLER.EXE'])
})

await check('isTrustedCwd rejects drive-relative guesses scraped from output on Windows', () => {
  assert.ok(!asb.isTrustedCwd('e:', true))
  assert.ok(asb.isTrustedCwd('D:\\', true))
  assert.ok(asb.isTrustedCwd('C:\\Users\\xxs_e', true))
  assert.ok(asb.isTrustedCwd('/home/ubuntu', false))
})

await check('promptCwd reads PowerShell and cmd prompts, nothing else', () => {
  assert.strictEqual(asb.promptCwd('PS E:\\Toys> '), 'E:\\Toys')
  assert.strictEqual(asb.promptCwd('PS E:\\Toys> kiro-cli chat'), 'E:\\Toys')
  assert.strictEqual(asb.promptCwd('PS D:\\>'), 'D:\\')
  assert.strictEqual(asb.promptCwd('C:\\Users\\xxs_e>dir'), 'C:\\Users\\xxs_e')
  // What an agent prints is never a prompt, even when it names a real directory.
  assert.strictEqual(asb.promptCwd('Saved to "E:\\Toys\\TV\\" as requested'), null)
  assert.strictEqual(asb.promptCwd('> Initializing · type to queue a message'), null)
  assert.strictEqual(asb.promptCwd('Learn more: https://kiro.dev/docs/cli/v3/'), null)
  assert.strictEqual(asb.promptCwd('PS HKLM:\\Software>'), null)
  assert.strictEqual(asb.promptCwd(null), null)
})

await check('looksLikePath recognises Windows locations', () => {
  // The screenshot's case: a drive-letter path must not be treated as a bare command.
  assert.ok(asb.looksLikePath('C:\\Users\\xxs_e\\.local\\bin\\asbutler.exe', true))
  assert.ok(asb.looksLikePath('C:/Users/xxs_e/asbutler.exe', true))
  assert.ok(!asb.looksLikePath('asbutler', true))
  assert.ok(asb.looksLikePath('/usr/local/bin/asbutler', false))
  assert.ok(!asb.looksLikePath('asbutler', false))
})

await check('a Windows PATH survives splitting, which ":" destroyed', () => {
  // Why Windows never found it: splitting on ':' turned C:\Users\… into "C" and "\Users\…".
  const winPath = 'C:\\Users\\xxs_e\\.local\\bin;C:\\Windows\\system32'
  assert.deepStrictEqual(winPath.split(';'), ['C:\\Users\\xxs_e\\.local\\bin', 'C:\\Windows\\system32'])
  assert.ok(winPath.split(':').length > 2, 'splitting on ":" shatters drive letters')
})

await check('SEARCH_DIRS carries no paths from the other platform', () => {
  const unixish = asb.SEARCH_DIRS.filter(d => d.startsWith('/'))
  assert.strictEqual(asb.IS_WINDOWS ? unixish.length : 0, 0, asb.SEARCH_DIRS.join(' '))
  assert.ok(asb.SEARCH_DIRS.every(d => d.length > 0))
})

await check('shortIds keeps an 8-char prefix when nothing collides', () => {
  const m = asb.shortIds(['1bb9ee04-62d1-412b', 'dfe431f8-c634-4f26'])
  assert.strictEqual(m.get('1bb9ee04-62d1-412b'), '1bb9ee04')
})

await check('shortIds discriminates Kiro v3 ids that differ only in the suffix', () => {
  // Three real sessions in one directory, same title, same 'cli_bf4c' prefix.
  const ids = [
    'cli_bf4c16a8-ed4d-44ef-ba96-44f3104d26f7_Cqt24wzJ',
    'cli_bf4c16a8-ed4d-44ef-ba96-44f3104d26f7_rWOJyjQx',
    'cli_bf4c16a8-ed4d-44ef-ba96-44f3104d26f7_qOxLRWht',
  ]
  const got = ids.map(i => asb.shortIds(ids).get(i))
  assert.deepStrictEqual(got, ['Cqt24wzJ', 'rWOJyjQx', 'qOxLRWht'])
  assert.strictEqual(new Set(got).size, 3)
})

await check('shortIds discriminates Codex time-ordered ids', () => {
  const ids = ['01a10af7-b47d-7570-a860-87a5614d8cb7', '01a10af7-6539-7c51-84b9-a039816af496']
  const got = ids.map(i => asb.shortIds(ids).get(i))
  assert.strictEqual(new Set(got).size, 2, got.join(' '))
})

await check('shortIds falls back when two ids are identical', () => {
  // Same id in Kiro's v1 and v2 stores: the store badge is what tells them apart.
  const ids = ['4a951bcf-5708-40ac-ac35-0be5c6512f39', '4a951bcf-5708-40ac-ac35-0be5c6512f39']
  assert.strictEqual(asb.shortIds(ids).get(ids[0]), '4a951bcf')
})

await check('lastTurnOf takes the prompt and the final reply, skipping empty ones', () => {
  const turn = asb.lastTurnOf({ turns: [{ messages: [
    { role: 'user', text: '# Brief\n\nfix **it**', at: '2026-12-25T06:03:44Z' },
    { role: 'assistant', text: 'looking' },
    { role: 'assistant', text: 'Done: `a.ts`\n\n| a | b |\n|---|---|\n' },
    { role: 'assistant', text: '  ' },
  ] }] })
  assert.deepStrictEqual(turn.user, { text: '# Brief\n\nfix **it**', at: '2026-12-25T06:03:44Z' }, 'kept as written, for copying')
  assert.deepStrictEqual([turn.user, turn.agent].map(m => asb.plainText(m.text)), ['Brief fix it', 'Done: a.ts | a | b |'])
  assert.deepStrictEqual(asb.lastTurnOf({ turns: [] }), { user: undefined, agent: undefined })
})

await check('OscReader finds sequences cut anywhere, with either ending', () => {
  const stream = Buffer.from('a\x1b]0;标题\x07b\x1b[1m\x1b]7501;state=idle\x1b\\c')
  for (let i = 0; i <= stream.length; i++) {
    const reader = new status.OscReader()
    assert.deepStrictEqual([...reader.read(stream.subarray(0, i)), ...reader.read(stream.subarray(i))], ['0;标题', '7501;state=idle'], `cut at ${i}`)
  }
})

const agentsAfter = (...oscs) => {
  const agents = new status.TerminalAgents()
  oscs.forEach(osc => agents.apply(osc))
  return agents
}

await check('an agent waiting for the user outweighs the rest, and answering clears it', () => {
  const agents = agentsAfter('7501;state=working:app=codex', '7501;state=blocked:kind=permission:id=a/b')
  assert.deepStrictEqual([agents.urgent, agents.state], ['blocked', 'blocked'])
  agents.apply('7501;state=clear:id=a')
  assert.deepStrictEqual([agents.urgent, agents.state], ['working', 'working'])
  assert.strictEqual(agents.apply('7501;?'), 'query')
  assert.strictEqual(agents.apply('7501;state=paused'), null, 'a state from a later revision')
})

await check('a result shows until seen, and a repeat of it is not news', () => {
  const agents = agentsAfter('7501;state=done:app=claude-code')
  assert.strictEqual(agents.urgent, 'done')
  agents.see()
  assert.deepStrictEqual([agents.urgent, agents.apply('7501;state=done:app=claude-code'), agents.urgent], [null, null, null])
  agents.apply('7501;state=working:app=claude-code')
  agents.apply('7501;state=done:app=claude-code')
  assert.strictEqual(agents.urgent, 'done')
})

await check('a shell prompt ends what a killed agent left, but not an unseen result', () => {
  for (const prompt of ['133;A', '1337;CurrentDir=/tmp']) {
    assert.strictEqual(agentsAfter('7501;state=blocked:app=codex', prompt).urgent, null)
    assert.strictEqual(agentsAfter('7501;state=error:app=codex', prompt).urgent, 'error')
  }
})

await check('the running session is named by its resume command, its title, or our own Resume', () => {
  const rows = [
    { id: 'k1', agent: 'Kiro', store: 'v3', title: 'Same' }, { id: 'c1', agent: 'Claude Code', store: '', title: '主力 开发' },
    { id: 'c2', agent: 'Claude Code', store: '', title: 'Same' }, { id: 'c3', agent: 'Claude Code', store: '', title: 'Same', locked: true },
    { id: 'x1', agent: 'Codex', store: '', title: 'Fix it' },
  ]
  const runs = agents => agents.session(rows, asb.rowKey)?.id
  const argv = a => a.map(x => Buffer.from(x).toString('base64')).join(',')
  assert.strictEqual(runs(agentsAfter(`7577;pid=1:time=1:argv=${argv(['kiro-cli', '--resume-id', 'k1'])}:mac=0`)), 'k1')
  assert.strictEqual(runs(agentsAfter('7501;state=idle:app=claude-code', '0;✳ 主力 开发')), 'c1')
  assert.strictEqual(runs(agentsAfter('7501;state=idle:app=codex', '0;Fix it | my-project')), 'x1')
  const kiro = agentsAfter('7501;state=working:app=kiro-cli', '0;◐ kiro: Same')
  assert.strictEqual(runs(kiro), 'k1')
  assert.strictEqual(kiro.apply('0;◓ kiro: Same'), null, 'a spinner is not a new title')
  const long = 'Find out how the terminal title is cut when a thread name runs past eighty characters'
  rows.push({ id: 'x2', agent: 'Codex', store: '', title: long.slice(0, 80) + '…' })
  assert.strictEqual(runs(agentsAfter('7501;state=idle:app=codex', `0;${long.slice(0, 45)}... | my-project`)), 'x2')
  assert.strictEqual(runs(agentsAfter('7501;state=idle:app=codex', `0;${long} | my-project`)), 'x2')
  assert.strictEqual(runs(agentsAfter('7501;state=idle:app=codex', '0;Fix | my-project')), undefined, 'a shorter title is another one')
  assert.strictEqual(runs(agentsAfter('0;主力 开发')), undefined, 'a title alone may be the shell\'s')
  const twins = agentsAfter('7501;state=idle:app=claude-code', '0;Same')
  assert.strictEqual(runs(twins), undefined, 'two sessions share the title')
  twins.resuming(asb.rowKey(rows[3]))
  assert.strictEqual(runs(twins), 'c3')
  twins.apply('133;A')
  assert.strictEqual(runs(twins), undefined)
})

await check('placeKey separates hosts that share a path', () => {
  const ssh = host => ({ options: { user: 'ubuntu', host, port: 22 } })
  const keys = [undefined, ssh('a'), ssh('b')].map(p => asb.placeKey('/home/ubuntu', p))
  assert.strictEqual(new Set(keys).size, 3)
  assert.strictEqual(asb.placeKey('/home/ubuntu', ssh('a')), keys[1])
})

await check('sortSessions orders by instant across offsets', () => {
  const rows = [
    { id: 'old', modifiedAt: '2026-12-25T09:00:00+08:00', messageCount: 9, fileSize: 1 },
    { id: 'new', modifiedAt: '2026-12-25T02:00:00+00:00', messageCount: 1, fileSize: 5 },
  ]
  assert.deepStrictEqual(asb.sortSessions(rows, 'updated').map(r => r.id), ['new', 'old'])
  assert.deepStrictEqual(asb.sortSessions(rows, 'messages').map(r => r.id), ['old', 'new'])
})

await check('shortModel drops only the vendor', () => {
  const short = ['claude-opus-5-5', 'openai.gpt-6.2-astra', 'us.anthropic.claude-opus-5-5', 'gpt-5.5', 'auto'].map(asb.shortModel)
  assert.deepStrictEqual(short, ['opus-5-5', 'gpt-6.2-astra', 'opus-5-5', 'gpt-5.5', 'auto'])
})

await check('localRunner reports what asbutler said, not the command line', () =>
  assert.rejects(asb.localRunner('/bin/sh', '/bin').run(['-c', 'echo "show: no session with id \\"x\\"" >&2; exit 1']),
    e => e.message === 'show: no session with id "x"' && asb.isGone(e.message)))

await check('a delete gets time for every session, since agents take seconds each', async () => {
  const limits = []
  const runner = { where: 'h', run: async (argv, ms) => { limits.push(ms); return '[]' } }
  await asb.removeSessions(runner, ['a', 'b', 'c'].map(id => ({ id, store: 'v3', cwd: '/w' })))
  assert.deepStrictEqual(limits, [180_000])
})

await check('parseVersion reads a newer release only from GitHub', () => {
  const says = (tag, url) => `asbutler v0.8.7\n\nA newer release is available: ${tag}\n  ${url}\n  run \`asbutler update\` to install it\n`
  const page = 'https://github.com/aleck31/agent-session-butler/releases/tag/v0.9.0'
  assert.deepStrictEqual(asb.parseVersion(says('v0.9.0', page)), { current: '0.8.7', latest: '0.9.0', url: page })
  assert.deepStrictEqual(asb.parseVersion(says('v0.9.0', 'file:///etc/passwd')), { current: '0.8.7' })
  assert.deepStrictEqual(asb.parseVersion('asbutler v0.9.1\n'), { current: '0.9.1' })
  assert.strictEqual(asb.parseVersion('unknown command'), null)
})

await check('an update counts only once the version has changed', async () => {
  const runner = (after, stderr) => ({ exec: async () => ({ stdout: 'v0.8.7 → v0.9.0', stderr }), run: async () => `asbutler v${after}\n` })
  assert.deepStrictEqual(await asb.updateAsbutler(runner('0.9.0', ''), '0.8.7'), { current: '0.9.0' })
  await assert.rejects(asb.updateAsbutler(runner('0.8.7', 'update: permission denied\n'), '0.8.7'), { message: 'permission denied' })
})

await check('ago and splitCwd read as the card shows them', () => {
  const now = Date.parse('2026-12-25T12:00:00Z')
  const at = ms => asb.ago(new Date(now - ms).toISOString(), now)
  assert.deepStrictEqual([at(5e3), at(3e5), at(72e5), at(4 * 864e5), at(40 * 864e5)], ['just now', '5m ago', '2h ago', '4d ago', '1mo ago'])
  assert.deepStrictEqual(asb.splitCwd('/Users/a/repos/x', '/Users/a'), ['~/repos/', 'x'])
  assert.deepStrictEqual(asb.splitCwd('/Users/ab/x', '/Users/a'), ['/Users/ab/', 'x'])
  assert.deepStrictEqual(asb.splitCwd('C:\\\\w\\\\x'.replace(/\\\\/g, '\\')), ['C:\\w\\', 'x'])
  assert.deepStrictEqual(asb.splitCwd('/'), ['', '/'])
})

console.log(`\n${passed} passed`)
