import { Injectable, NgZone } from '@angular/core'
import { randomBytes } from 'crypto'
import { Subject, merge } from 'rxjs'
import { startWith } from 'rxjs/operators'
import { AppService, BaseTabComponent, HotkeysService, NotificationsService, SplitTabComponent } from 'tabby-core'

import { OscReader, STATUS_QUERY_REPLY, State, TerminalAgents, mostUrgent } from './agentStatus'
import { AGENT_ICONS } from './icons'

export const NEXT_WAITING_HOTKEY = 'agent-sessions-next-waiting'

const QUIET_MS = 1500

/** Static on purpose: an animated title once kept Tabby's main process at 100% CPU on macOS. */
const COLORS: Partial<Record<State, string>> = {
  blocked: '#f0a020',
  error: '#e5534b',
  done: '#3fb26f',
  working: 'rgba(128, 140, 155, .75)',
}

/** Sized here: Tabby stretches an svg in a tab's icon to 100% of a box that has no size. */
const TAB_ICONS = Object.fromEntries(Object.entries(AGENT_ICONS)
  .map(([agent, svg]) => [agent, svg.replace('<svg ', '<svg style="width: 14px; height: 14px; display: block; margin-right: 3px" ')]))

/** First in a session's middleware, since Tabby's own keeps some sequences to itself. Passes everything on. */
class AgentTap {
  readonly outputToSession$ = new Subject<Buffer>()
  readonly outputToTerminal$ = new Subject<Buffer>()
  private reader = new OscReader()

  constructor(private onOsc: (osc: string) => void, private onOutput: () => void) { }

  feedFromSession(data: Buffer): void {
    this.reader.read(data).forEach(this.onOsc)
    this.onOutput()
    this.outputToTerminal$.next(data)
  }

  feedFromTerminal(data: Buffer): void {
    this.outputToSession$.next(data)
  }

  close(): void {
    this.outputToSession$.complete()
    this.outputToTerminal$.complete()
  }
}

/** Listens to every terminal for what its agent reports, and shows it on the tab's header. ADR-0003. */
@Injectable({ providedIn: 'root' })
export class AgentStatusService {
  /** The terminal whose agent reported something new. */
  readonly changed$ = new Subject<any>()
  private agents = new Map<any, TerminalAgents>()
  private tapped = new WeakSet<object>()
  private painted = new WeakSet<object>()
  private lastOutput = new WeakMap<object, number>()
  private checking = new WeakSet<object>()

  constructor(
    private app: AppService,
    private notifications: NotificationsService,
    private zone: NgZone,
    hotkeys: HotkeysService,
  ) {
    // Agents report their resume command only where this is set; new terminals inherit it.
    process.env.OSC7577_TOKEN = randomBytes(24).toString('base64url')

    merge(app.tabsChanged$, app.tabOpened$).pipe(startWith(null)).subscribe(() => this.attach())
    app.activeTabChange$.subscribe(() => this.look())
    window.addEventListener('focus', () => this.zone.run(() => this.look()))
    hotkeys.hotkey$.subscribe(id => {
      if (id === NEXT_WAITING_HOTKEY) {
        this.goToNextWaiting()
      }
    })
  }

  of(terminal: any): TerminalAgents | undefined {
    return this.agents.get(terminal)
  }

  /** True as well for a terminal that has printed nothing yet, or that could not be listened to. */
  printedSince(terminal: any, time: number): boolean {
    return (this.lastOutput.get(terminal) ?? Infinity) >= time
  }

  private terminalsIn(top: BaseTabComponent): any[] {
    return (top instanceof SplitTabComponent ? top.getAllTabs() : [top]).filter((t: any) => t.sessionChanged$)
  }

  private attach(): void {
    for (const top of this.app.tabs) {
      this.paint(top)
      for (const terminal of this.terminalsIn(top)) {
        if (this.agents.has(terminal)) {
          continue
        }
        this.agents.set(terminal, new TerminalAgents())
        terminal.sessionChanged$.pipe(startWith(terminal.session)).subscribe((s: any) => this.tap(terminal, s))
        terminal.destroyed$.subscribe(() => this.agents.delete(terminal))
      }
    }
  }

  private tap(terminal: any, session: any): void {
    if (!session?.middleware?.unshift || this.tapped.has(session)) {
      return
    }
    this.tapped.add(session)
    const agents = this.agents.get(terminal)!
    this.tell(terminal, agents.ended())
    const tap = new AgentTap(osc => {
      const result = agents.apply(osc)
      if (result === 'query') {
        tap.outputToSession$.next(Buffer.from(STATUS_QUERY_REPLY))
      } else {
        this.tell(terminal, result)
      }
    }, () => this.checkOnceQuiet(terminal, agents))
    session.middleware.unshift(tap)
    session.closed$?.subscribe(() => this.tell(terminal, agents.ended()))
  }

  private tell(terminal: any, result: 'changed' | null): void {
    if (result) {
      this.zone.run(() => {
        this.look()
        this.changed$.next(terminal)
      })
    }
  }

  /** What is on screen has been seen, so a finished turn there needs no mark. */
  private look(): void {
    if (this.app.activeTab && document.hasFocus()) {
      for (const terminal of this.terminalsIn(this.app.activeTab)) {
        this.agents.get(terminal)?.see()
      }
    }
  }

  /**
   * For shells that report nothing at their prompt: a killed agent leaves at least the prompt's output
   * behind, so look once the terminal has gone quiet. Polling instead would cost power all the time.
   */
  private checkOnceQuiet(terminal: any, agents: TerminalAgents): void {
    this.lastOutput.set(terminal, Date.now())
    if (!agents.running || this.checking.has(terminal)) {
      return
    }
    this.checking.add(terminal)
    const check = async () => {
      const wait = this.lastOutput.get(terminal)! + QUIET_MS - Date.now()
      if (wait > 0) {
        setTimeout(check, wait)
        return
      }
      this.checking.delete(terminal)
      if (agents.running && await onlyShells(terminal).catch(() => false)) {
        this.tell(terminal, agents.ended())
      }
    }
    this.zone.runOutsideAngular(() => setTimeout(check, QUIET_MS))
  }

  private urgent(top: BaseTabComponent): State | null {
    return mostUrgent(this.terminalsIn(top).map(t => this.agents.get(t)?.urgent ?? null))
  }

  /** The focused pane's agent, else any in the tab. */
  private icon(top: BaseTabComponent): string | null {
    const focused = top instanceof SplitTabComponent ? top.getFocusedTab() : null
    const agent = [focused, ...this.terminalsIn(top)].map(t => this.agents.get(t)?.agent).find(a => a)
    return agent ? TAB_ICONS[agent] ?? null : null
  }

  private paint(top: BaseTabComponent): void {
    if (!this.painted.has(top)) {
      this.painted.add(top)
      overlay(top, 'color', () => COLORS[this.urgent(top) ?? 'idle'] ?? null)
      overlay(top, 'icon', () => this.icon(top))
    }
  }

  private goToNextWaiting(): void {
    const { tabs, activeTab } = this.app
    const from = activeTab ? tabs.indexOf(activeTab) + 1 : 0
    const next = [...tabs.slice(from), ...tabs.slice(0, from)].find(t => this.urgent(t) === 'blocked')
    if (!next) {
      this.notifications.info('No agent is waiting for you')
      return
    }
    this.app.selectTab(next)
    if (next instanceof SplitTabComponent) {
      next.focus(this.terminalsIn(next).find(t => this.agents.get(t)?.urgent === 'blocked'))
    }
  }
}

/**
 * Shows `value` in place of a tab's own property without setting it, so what the user or profile chose
 * comes back by itself and is never saved over. A split's own is only its focused pane's.
 */
function overlay(top: BaseTabComponent, name: 'color' | 'icon', value: () => string | null): void {
  let proto = Object.getPrototypeOf(top)
  while (proto && !Object.getOwnPropertyDescriptor(proto, name)) {
    proto = Object.getPrototypeOf(proto)
  }
  const own = proto && Object.getOwnPropertyDescriptor(proto, name)
  if (own?.get && own.set) {
    Object.defineProperty(top, name, {
      configurable: true,
      get: () => value() ?? own.get!.call(top),
      set: v => own.set!.call(top, v),
    })
  }
}

const SHELL = /^-?(login|zsh|bash|sh|dash|ksh|fish|nu|pwsh|powershell|cmd|clink\w*|conhost|openconsole)(\.exe)?$/i
const isShell = (command?: string) => SHELL.test((command ?? '').split(/[\\/]/).pop()!)

/**
 * Over SSH Tabby lists no processes, so nothing is concluded there.
 *
 * Walks down from the terminal's first process. `session.getChildProcesses()` starts from what Tabby
 * takes for the shell 2s after opening, which is the agent itself when that was started at once.
 */
async function onlyShells(terminal: any): Promise<boolean> {
  const pty = terminal.session?.pty
  if (!pty?.getChildProcessesInternal || !isShell(terminal.profile?.options?.command)) {
    return false
  }
  const pids = [await pty.getPID()]
  while (pids.length) {
    for (const child of await pty.getChildProcessesInternal(pids.pop())) {
      if (!isShell(child.command)) {
        return false
      }
      pids.push(child.pid)
    }
  }
  return true
}
