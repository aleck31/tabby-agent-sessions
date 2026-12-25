// What an agent says about itself in its own terminal. No Angular here, so `npm test` can run it.
import type { AgentSession } from './asbutler'

export type State = 'idle' | 'working' | 'done' | 'blocked' | 'error'

interface Status {
  state: State
  app?: string
  /** The user has looked at the terminal since; only `done` and `error` care. */
  seen: boolean
}

const STATES: State[] = ['idle', 'working', 'done', 'blocked', 'error']
/** Most urgent first; `idle` never shows. */
const URGENCY: State[] = ['blocked', 'error', 'done', 'working']
const MAX_REPORT = 4096
const MAX_RECORDS = 256
const ID = /^[A-Za-z0-9_.+-]{1,32}(\/[A-Za-z0-9_.+-]{1,32}){0,7}$/

/** asbutler's `agent`, by the name each gives itself in OSC 7501. */
const AGENTS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', 'kiro-cli': 'Kiro' }

export const STATUS_QUERY_REPLY =
  '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'

/** Picks the OSC sequences out of terminal output, however it was cut into chunks. */
export class OscReader {
  private rest: Buffer | null = null

  read(chunk: Buffer): string[] {
    const data = this.rest ? Buffer.concat([this.rest, chunk]) : chunk
    this.rest = null
    const found: string[] = []
    let at = 0
    for (;;) {
      const start = data.indexOf('\x1b]', at)
      if (start < 0) {
        if (data[data.length - 1] === 0x1b) {
          this.rest = data.subarray(data.length - 1)
        }
        return found
      }
      const ends = [data.indexOf('\x07', start), data.indexOf('\x1b\\', start)].filter(i => i >= 0)
      if (!ends.length) {
        // Longer than any sequence read here, such as an inline image: let it go.
        this.rest = data.length - start <= 2 * MAX_REPORT ? data.subarray(start) : null
        return found
      }
      const end = Math.min(...ends)
      found.push(data.subarray(start + 2, end).toString())
      at = end + 1
    }
  }
}

function pairs(body: string): Map<string, string> {
  return new Map(body.split(':').filter(p => p.includes('=')).map(p => {
    const i = p.indexOf('=')
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()]
  }))
}

/** The agents in one terminal: OSC 7501 for their state, 7577 and the title for which session they run. */
export class TerminalAgents {
  private records = new Map<string, Status>()
  /** From OSC 7577: the command that brings this very session back, so it names the session. */
  private resumeArgv: string[] | null = null
  private title = ''
  private resumed: string | null = null
  /** An agent is at the controls, rather than only having left a result behind. */
  running = false

  /** Applies one OSC; `query` asks for STATUS_QUERY_REPLY. */
  apply(osc: string): 'query' | 'changed' | null {
    const i = osc.indexOf(';')
    const code = osc.slice(0, i)
    const body = osc.slice(i + 1)
    switch (code) {
      case '7501':
        return body.trim() === '?' ? 'query' : this.report(body)
      case '7577':
        return this.resumable(body)
      case '0':
      case '2': {
        // Kiro turns a spinner in front of its title several times a second; that is not news.
        const title = body.replace(/^[^\p{L}\p{N}"'([/~]+\s/u, '').trim()
        const same = title === this.title
        this.title = title
        return this.running && !same ? 'changed' : null
      }
      // A shell draws its prompt: whatever ran here has ended.
      case '133':
      case '633':
        return /^A\b/.test(body) ? this.ended() : null
      case '1337':
        return body.startsWith('CurrentDir=') ? this.ended() : null
      case '7':
        return this.ended()
      default:
        return null
    }
  }

  /** What the agent is doing now, seen or not; one waiting worker outweighs the agent itself. */
  get state(): State | null {
    return [...this.records.values()].find(r => r.state === 'blocked')?.state ?? this.records.get('')?.state ?? null
  }

  /** asbutler's name for the agent running here; null for one it does not know, or none. */
  get agent(): string | null {
    return this.running ? AGENTS[this.app ?? ''] ?? null : null
  }

  private get app(): string | undefined {
    return [...this.records.values()].find(r => r.app)?.app
  }

  /** The most urgent state nobody has seen yet; null when there is nothing to show. */
  get urgent(): State | null {
    const shown = [...this.records.values()].filter(r => !r.seen).map(r => r.state)
    return URGENCY.find(s => shown.includes(s)) ?? null
  }

  /** The user is looking at this terminal. */
  see(): 'changed' | null {
    const fresh = [...this.records.values()].filter(r => !r.seen && (r.state === 'done' || r.state === 'error'))
    fresh.forEach(r => r.seen = true)
    return fresh.length ? 'changed' : null
  }

  /** The agent is gone, which a killed one never says. Results stay until seen. */
  ended(): 'changed' | null {
    const before = this.records.size + (this.resumeArgv || this.resumed ? 1 : 0)
    for (const [id, r] of this.records) {
      if (r.seen || (r.state !== 'done' && r.state !== 'error')) {
        this.records.delete(id)
      }
    }
    this.resumeArgv = null
    this.resumed = null
    this.running = false
    return this.records.size < before ? 'changed' : null
  }

  /** Resume was typed into this terminal from the list. */
  resuming(key: string): void {
    this.resumed = key
  }

  /**
   * The row this terminal runs, or null when that is not certain. Claude Code and Kiro's v2 engine send no
   * 7577, but their terminal title is the session's title, as is one part of Codex's.
   */
  session(rows: AgentSession[], key: (s: AgentSession) => string): AgentSession | null {
    if (!this.running) {
      return null
    }
    const named = rows.filter(s => this.resumeArgv?.some(a => a === s.id || a.endsWith('=' + s.id)))
    if (named.length) {
      return named[0]
    }
    const agent = this.agent
    const parts = agent === 'Codex' ? this.title.split(' | ')
      : [agent === 'Kiro' ? this.title.replace(/^kiro: /, '') : this.title]
    const titled = rows.filter(s => s.agent === agent && parts.some(part => sameTitle(s.title, part)))
    if (titled.length === 1) {
      return titled[0]
    }
    // Only while held: `/clear` moves the agent on to another session.
    return rows.find(s => key(s) === this.resumed && s.locked) ?? null
  }

  private report(body: string): 'changed' | null {
    const p = pairs(body)
    const id = p.get('id') ?? ''
    if (body.length > MAX_REPORT || (id && !ID.test(id))) {
      return null
    }
    const state = p.get('state')
    if (state === 'clear') {
      const had = this.records.size
      for (const known of [...this.records.keys()]) {
        if (!id || known === id || known.startsWith(id + '/')) {
          this.records.delete(known)
        }
      }
      return this.records.size < had ? 'changed' : null
    }
    if (!STATES.includes(state as State)) {
      return null
    }
    this.running = true
    const old = this.records.get(id)
    this.records.delete(id)
    if (this.records.size >= MAX_RECORDS) {
      this.records.delete(this.records.keys().next().value!)
    }
    // Saying `done` twice is one result, not a new one.
    const same = old?.state === state
    this.records.set(id, { state: state as State, app: p.get('app'), seen: same && old!.seen })
    return same ? null : 'changed'
  }

  /** The mac is not checked: this only marks a row, never runs the command, and ssh carries no token. */
  private resumable(body: string): 'changed' | null {
    const p = pairs(body)
    if (body.length > MAX_REPORT) {
      return null
    }
    this.resumeArgv = p.get('clear') ? null
      : (p.get('argv') ?? '').split(',').map(a => Buffer.from(a, 'base64').toString())
    this.running ||= !!this.resumeArgv
    return 'changed'
  }
}

/** Either may be cut short: asbutler ends such a title with `…`, Codex ends its terminal's with `...`. */
function sameTitle(listed: string, shown: string): boolean {
  const [a, b] = [listed, shown].map(t => t.replace(/\s+/g, ' ').trim())
  const [startA, startB] = [a, b].map(t => t.replace(/(…|\.{3})$/, ''))
  return !!startA && !!startB && (a === b || (startB !== b && a.startsWith(startB)) || (startA !== a && b.startsWith(startA)))
}

export function mostUrgent(states: (State | null)[]): State | null {
  return URGENCY.find(s => states.includes(s)) ?? null
}
