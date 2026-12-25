import { Component, ElementRef, EventEmitter, Input, NgZone, OnDestroy, OnInit, Output } from '@angular/core'
import { DomSanitizer, SafeHtml } from '@angular/platform-browser'
import { homedir } from 'os'
import { EMPTY, Subject, merge, of } from 'rxjs'
import { filter, startWith, switchMap, takeUntil } from 'rxjs/operators'
import {
  AppService,
  BaseTabComponent,
  ConfigService,
  NotificationsService,
  PlatformService,
  SplitTabComponent,
} from 'tabby-core'

import {
  AgentSession,
  AsbutlerVersion,
  IS_WINDOWS,
  LastTurn,
  RemoveResult,
  Runner,
  SEARCH_DIRS,
  SortKey,
  ago,
  asbutlerVersion,
  humanSize,
  isGone,
  listSessions,
  childPath,
  localRunner,
  needsAllWithId,
  placeKey,
  plainText,
  remoteRunner,
  isPlaceholderTitle,
  isTrustedCwd,
  promptCwd,
  rowKey,
  shortIds,
  shortModel,
  showLastTurn,
  sortSessions,
  splitCwd,
  removeSessions as asbutlerRemove,
  resumeLine,
  renameSession,
  resolveBinary,
  updateAsbutler,
} from './asbutler'
import { State } from './agentStatus'
import { AgentStatusService } from './agentStatus.service'
import { AGENT_ICONS, OTHER_AGENT_ICON, UI_ICONS } from './icons'

/** Injected by webpack's DefinePlugin; tells you which bundle Tabby actually loaded. */
declare const __PLUGIN_BUILD__: string

/** Coming back to a tab re-reads its directory only when the rows are older than this. */
const FRESH_MS = 30_000

const NO_TERMINAL = 'no-terminal'
const NO_DIRECTORY = 'no-directory'
const STARTING = 'starting'

/** How long a terminal may take to report its directory before the list says it doesn't. */
const START_MS = 3000

/** asbutler itself looks for a release once a day, so asking it more often finds nothing new. */
const VERSION_MS = 24 * 3600_000

/** How long "updated" stays before the notice goes. */
const DONE_MS = 5000

/** The asbutler on one machine. */
interface Butler {
  version: AsbutlerVersion | null
  askedAt: number
  phase?: 'updating' | 'done' | 'failed'
  reason?: string
}

/** By machine, and outside the component: hiding the sidebar must not lose an update under way. */
const butlers = new Map<string, Butler>()

const SKIP_KEY = 'tabby-agent-sessions:skipped-asbutler:'

interface Place {
  /** `placeKey` of the directory, or why there is none. */
  id: string
  cwd: string | null
  /** The terminal stopped reporting a directory; this is the last one it reported. */
  held: boolean
  session: any
  /** `placeKey` of the machine alone. */
  machine?: string
  /** The tab the session runs in. */
  terminal?: any
}

@Component({
  selector: 'agent-session-list',
  template: `
    <!-- Classes stay as-prefixed: Tabby's global Bootstrap matches bare names like .row or .card. -->
    <div class="as-panel">
      <div class="as-head" [class.as-drag]="!pane" [class.as-titlebar]="titleBar">
        <strong>Agent Sessions</strong>
        <!-- Names the host when remote, so a wrong target or silent failure stays visible. -->
        <span class="as-where" *ngIf="transport" [title]="remoteAddress">{{ transport }}</span>
        <button class="as-ib" (click)="refresh()" [disabled]="loading || !place.cwd"
                [title]="(loading ? 'Loading…' : 'Refresh') + (butler?.version ? ' · asbutler ' + butler!.version!.current : '') + ' · build ' + build">
          <span class="as-spin" *ngIf="loading"></span>
          <span class="as-ic" *ngIf="!loading" [innerHTML]="ui.refresh"></span>
        </button>
        <button class="as-ib" (click)="hide.emit()" title="Hide">
          <span class="as-ic" [innerHTML]="ui.hide"></span>
        </button>
      </div>
      <div class="as-cwd" [title]="place.cwd || ''">
        <span class="as-ic" [innerHTML]="ui.folder"></span>
        <span class="as-path" *ngIf="place.cwd">{{ cwdParts[0] }}<strong>{{ cwdParts[1] }}</strong></span>
        <span class="as-path" *ngIf="!place.cwd">{{ noCwdMessage }}</span>
      </div>
      <div class="as-held" *ngIf="place.held"
           title="This terminal stopped reporting a directory — an agent is probably using the whole screen. Showing the last one it reported.">last reported directory</div>
      <div class="as-err" *ngIf="error">{{ error }}</div>
      <div class="as-hint" *ngIf="error?.includes('not installed')">
        Get it from
        <a class="as-link" href="https://github.com/aleck31/agent-session-butler/releases"
           (click)="openReleases($event)">the asbutler releases page</a>
      </div>

      <ng-container *ngIf="sessions.length">
        <label class="as-search">
          <span class="as-ic" [innerHTML]="ui.search"></span>
          <input #search placeholder="Search sessions" spellcheck="false" [value]="query"
                 (input)="setQuery(search.value)" (keydown.escape)="setQuery('')">
        </label>
        <!-- Filters the rows already fetched; re-querying with -a would cost another subprocess. -->
        <div class="as-bar">
          <button class="as-chip" [class.as-chip-on]="agentFilter === null"
                  (click)="setAgentFilter(null)">All {{ sessions.length }}</button>
          <ng-container *ngIf="agentCounts.length > 1">
            <button class="as-chip" *ngFor="let a of agentCounts"
                    [class.as-chip-on]="agentFilter === a.agent" [title]="a.agent"
                    (click)="setAgentFilter(a.agent)">
              <span class="as-ic" [innerHTML]="agentIcon(a.agent)"></span>{{ a.count }}
            </button>
          </ng-container>
          <select class="as-sort" title="Sort by" [value]="sort" #sortBy (change)="setSort(sortBy.value)">
            <option value="updated">Last updated</option>
            <option value="messages">Most messages</option>
            <option value="size">Largest</option>
          </select>
          <span class="as-ic as-sort-ic" [innerHTML]="ui.sort"></span>
        </div>
      </ng-container>

      <div class="as-bulk" *ngIf="selectedIds.size > 1 && !stale">
        <span>{{ selectedIds.size }} selected</span>
        <button (click)="clearSelection()">Clear</button>
        <button class="as-danger" (click)="removeSelected()">Delete</button>
      </div>

      <!-- Dimmed and inert while these rows belong to a place we have already left. -->
      <div class="as-list" [class.as-stale]="stale && sessions.length">
        <div class="as-empty" *ngIf="loading && !sessions.length">Querying asbutler…</div>
        <div class="as-empty" *ngIf="!error && !loading && !visible.length">{{ emptyMessage }}</div>

        <div class="as-card" *ngFor="let s of visible; trackBy: trackRow"
             [class.as-selected]="selectedIds.has(key(s))"
             [class.as-here]="here === key(s)" [class.as-waiting]="here === key(s) && hereState === 'blocked'"
             [title]="here === key(s) ? 'Running in this terminal' + (hereState === 'blocked' ? ' · waiting for you' : '') : ''"
             [class.as-open]="openId === key(s)"
             [class.as-stale]="deleting.has(key(s))"
             (click)="onRowClick(s, $event)"
             (dblclick)="resume(s)">
          <div class="as-line">
            <!-- stopPropagation on every handler: the card's click/dblclick must not fire while typing. -->
            <input class="as-rename" *ngIf="editingId === key(s)" #renameInput
                   [value]="editingTitle"
                   (click)="$event.stopPropagation()"
                   (dblclick)="$event.stopPropagation()"
                   (keydown.enter)="commitRename(s, renameInput.value)"
                   (keydown.escape)="cancelRename()"
                   (blur)="commitRename(s, renameInput.value)">
            <span class="as-title" *ngIf="editingId !== key(s)"
                  [title]="s.title + '\\n\\n' + rowHint(s)">{{ s.title || '(untitled)' }}</span>
            <!-- stopPropagation first: without it these also hit the card's select/resume handlers. -->
            <span class="as-actions" (dblclick)="$event.stopPropagation()">
              <button class="as-act" *ngIf="isResumable(s)" title="Resume in the terminal"
                      (click)="$event.stopPropagation(); resume(s)" [innerHTML]="ui.resume"></button>
              <button class="as-act" *ngIf="isRenamable(s)" title="Rename"
                      (click)="$event.stopPropagation(); startRename(s)" [innerHTML]="ui.rename"></button>
              <button class="as-act as-danger" title="Delete permanently"
                      (click)="$event.stopPropagation(); remove(s)" [innerHTML]="ui.remove"></button>
            </span>
            <button class="as-act as-chevron" [title]="openId === key(s) ? 'Collapse' : 'Show the last turn'"
                    (dblclick)="$event.stopPropagation()"
                    (click)="$event.stopPropagation(); toggleDetails(s)" [innerHTML]="ui.chevron"></button>
          </div>
          <div class="as-meta">
            <span class="as-ic" [class.as-inuse]="s.locked" [title]="s.locked ? 'In use by a running agent' : ''"
                  [innerHTML]="agentIcon(s.agent)"></span>
            <span>{{ agentName(s.agent) }}</span>
            <span class="as-tag" *ngIf="s.store" [class.as-old]="s.store !== 'v3'"
                  [title]="storeHint(s)">{{ s.store }}</span>
            <span class="as-tag as-orphan" *ngIf="s.orphan"
                  title="This session's directory no longer exists">orphan</span>
            <span class="as-dot" [title]="breakdown(s)">{{ s.messageCount }} msgs</span>
            <span class="as-dot" [title]="s.modifiedAt | date: 'yyyy-MM-dd HH:mm'">{{ ago(s.modifiedAt) }}</span>
            <span class="as-dot" *ngIf="s.subagents">{{ s.subagents }} subagent{{ s.subagents > 1 ? 's' : '' }}</span>
            <span class="as-dot as-model" *ngIf="s.model" [title]="s.model">{{ shortModel(s.model) }}</span>
          </div>
          <!-- Double-clicking a word here selects it instead of resuming. -->
          <div class="as-details" *ngIf="openId === key(s)" (dblclick)="$event.stopPropagation()">
            <div class="as-buttons">
              <button class="as-primary" *ngIf="isResumable(s)" (click)="$event.stopPropagation(); resume(s)">
                <span class="as-ic" [innerHTML]="ui.resume"></span>Resume</button>
              <button *ngIf="isRenamable(s)" (click)="$event.stopPropagation(); startRename(s)">Rename</button>
              <button class="as-danger" (click)="$event.stopPropagation(); remove(s)">Delete</button>
            </div>
            <div class="as-note" *ngIf="!last && !lastError">Reading the last turn…</div>
            <div class="as-note" *ngIf="lastError">{{ lastError }}</div>
            <ng-container *ngIf="last">
              <ng-container *ngFor="let who of ['user', 'agent']">
                <div class="as-said" *ngIf="last[who]" [class.as-you]="who === 'user'">
                  <b>{{ who === 'user' ? 'You' : agentName(s.agent) }}</b>
                  <span class="as-at" *ngIf="last[who].at as at" [title]="at | date: 'yyyy-MM-dd HH:mm:ss'">{{ at | date: 'MM-dd HH:mm' }}</span>
                  <button class="as-act" [title]="copied === who ? 'Copied' : 'Copy the whole message'"
                          (click)="$event.stopPropagation(); copy(who, last[who].text)"
                          [innerHTML]="copied === who ? ui.copied : ui.copy"></button>
                  <p>{{ plainText(last[who].text) }}</p>
                </div>
              </ng-container>
              <div class="as-note" *ngIf="!last.user && !last.agent">No text in the last turn</div>
            </ng-container>
            <div class="as-facts">{{ breakdown(s) }}<br>
              {{ s.modifiedAt | date: 'yyyy-MM-dd HH:mm' }} · {{ s.sizeHuman }}<br>
              <span class="as-id"><code [title]="s.id">{{ s.id }}</code>
                <button class="as-act" [title]="copied === 'id' ? 'Copied' : 'Copy the session id'"
                        (click)="$event.stopPropagation(); copy('id', s.id)"
                        [innerHTML]="copied === 'id' ? ui.copied : ui.copy"></button></span></div>
          </div>
        </div>
      </div>

      <div class="as-update" *ngIf="notice as b" [ngSwitch]="b.phase">
        <div class="as-update-row" *ngSwitchCase="'updating'"><span class="as-spin"></span>Updating asbutler…</div>
        <div class="as-update-row as-ok" *ngSwitchCase="'done'">
          <span class="as-ic" [innerHTML]="ui.copied"></span>asbutler updated to {{ b.version!.current }}</div>
        <ng-container *ngSwitchCase="'failed'">
          <div class="as-update-row as-danger">
            <span class="as-ic" [innerHTML]="ui.failed"></span><span>asbutler was not updated</span>
            <button class="as-act" title="Dismiss" (click)="b.phase = undefined" [innerHTML]="ui.close"></button>
          </div>
          <div class="as-why">{{ b.reason }}</div>
          <div class="as-ways">
            <button class="as-link" (click)="copy('update', 'asbutler update')">{{ copied === 'update' ? 'Copied' : 'Copy command' }}</button>
            <button class="as-link" (click)="open(b.version!.url!)">Download</button>
          </div>
        </ng-container>
        <div class="as-update-row" *ngSwitchDefault>
          <span class="as-ic" [innerHTML]="ui.update"></span>
          <span class="as-path">asbutler {{ b.version!.current }} →
            <button class="as-new" title="What's new" (click)="open(b.version!.url!)">{{ b.version!.latest }}</button></span>
          <button class="as-go" (click)="update()">Update</button>
          <button class="as-act" title="Skip this version" (click)="skipUpdate()" [innerHTML]="ui.close"></button>
        </div>
      </div>
    </div>
  `,
  styles: [`
    /* Every shade is mixed from the theme's own two colours, so the list follows any scheme, dark or light. */
    :host { --as-ink: oklch(from var(--theme-bg) clamp(0, (.6 - l) * 1000, 1) 0 0);
            --as-strong: color-mix(in srgb, var(--theme-fg) 72%, var(--as-ink));
            --as-dim: color-mix(in srgb, var(--theme-fg) 78%, var(--theme-bg));
            --as-line: color-mix(in srgb, var(--theme-fg) 20%, transparent);
            --as-tint: color-mix(in srgb, var(--theme-fg) 7%, var(--theme-bg));
            --as-field: color-mix(in srgb, var(--theme-fg) 14%, var(--theme-bg));
            --as-red: #e5534b;
            display: block; height: 100%; min-height: 0; background: var(--as-tint); color: var(--theme-fg); }
    .as-panel { height: 100%; display: flex; flex-direction: column; font-size: 13px; line-height: 1.4; user-select: none; }
    button { background: none; border: 0; padding: 0; margin: 0; color: inherit; font: inherit; cursor: pointer; }
    button:disabled { cursor: default; opacity: .6; }
    button:focus-visible, select:focus-visible { outline: 2px solid var(--theme-primary); outline-offset: -1px; }
    /* ::ng-deep reaches innerHTML. Tabby's command palette, once opened, sizes every svg on the page to 100%. */
    :host ::ng-deep svg { width: 1em; height: 1em; }
    .as-ic { display: inline-grid; place-items: center; flex: none; font-size: 14px; line-height: 0; }
    .as-head { flex: none; height: 38px; padding: 0 8px 0 14px; display: flex; align-items: center; gap: 2px; }
    .as-head.as-drag { -webkit-app-region: drag; }
    /* Tabby's own tab bar colour, so the two read as one bar across the window. */
    .as-head.as-titlebar { background: var(--theme-bg-more-2); }
    .as-titlebar + .as-cwd { padding-top: 10px; }
    .as-head strong { flex: none; font-weight: 600; font-size: 14px; color: var(--as-strong); }
    .as-where { margin-left: 6px; color: var(--as-dim); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .as-ib { flex: none; width: 28px; height: 28px; border-radius: 6px; display: grid; place-items: center;
             color: var(--as-dim); -webkit-app-region: no-drag; }
    .as-ib .as-ic { font-size: 16px; }
    .as-head .as-ib:nth-last-child(2) { margin-left: auto; }
    .as-ib:hover:enabled { background: var(--as-field); color: var(--as-strong); }
    .as-spin { width: 12px; height: 12px; border: 2px solid currentColor; border-right-color: transparent;
               border-radius: 50%; animation: as-rot .7s linear infinite; }
    @keyframes as-rot { to { transform: rotate(360deg); } }
    .as-cwd { flex: none; padding: 0 14px 10px; display: flex; gap: 6px; align-items: center; color: var(--as-dim); font-size: 12.5px; }
    .as-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .as-path strong { color: var(--theme-fg); font-weight: 600; }
    .as-held { flex: none; margin: -6px 14px 10px 34px; color: var(--as-dim); font-style: italic; font-size: 12px; }
    .as-err { flex: none; margin: 0 14px 6px; color: var(--as-red); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
    .as-hint { flex: none; margin: 0 14px 10px; }
    .as-link { color: var(--theme-primary); text-decoration: underline; cursor: pointer; }
    .as-search { flex: none; margin: 0 12px 10px; height: 32px; padding: 0 10px; display: flex; align-items: center; gap: 8px;
                 border-radius: 7px; background: var(--as-field); color: var(--as-dim); }
    .as-search:focus-within { box-shadow: 0 0 0 1.5px var(--theme-primary); }
    .as-search input { flex: 1; min-width: 0; padding: 0; background: none; border: 0; outline: 0; color: var(--as-strong); font: inherit; }
    .as-search input::placeholder { color: var(--as-dim); opacity: 1; }
    .as-bar { flex: none; padding: 7px 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 4px;
              border-top: 1px solid var(--as-line); font-size: 12.5px; }
    .as-chip { height: 24px; padding: 0 8px; display: flex; align-items: center; gap: 5px; border-radius: 6px;
               color: var(--as-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .as-chip:hover { background: var(--as-field); }
    .as-chip.as-chip-on { background: var(--as-field); color: var(--as-strong); }
    .as-sort { margin-left: auto; height: 24px; padding: 0 20px 0 0; appearance: none; field-sizing: content; background: none; border: 0; border-radius: 6px;
               color: var(--as-dim); font: inherit; cursor: pointer; }
    .as-sort:hover, .as-sort:hover + .as-sort-ic { color: var(--as-strong); }
    /* Laid over the select, in place of its arrow, and lets clicks through to it. */
    .as-sort-ic { margin-left: -18px; color: var(--as-dim); pointer-events: none; }
    .as-sort option { background: var(--theme-bg); color: var(--theme-fg); }
    .as-bulk { flex: none; padding: 6px 14px; display: flex; align-items: center; gap: 14px; color: var(--as-strong);
               background: color-mix(in srgb, var(--theme-primary) 22%, transparent); }
    .as-bulk span { margin-right: auto; }
    .as-danger { color: var(--as-red); }
    .as-list { flex: 1; min-height: 0; overflow: hidden auto; border-top: 1px solid var(--as-line); }
    .as-list::-webkit-scrollbar { width: 8px; }
    .as-list::-webkit-scrollbar-thumb { background: var(--as-line); border-radius: 4px; }
    /* Inert as well as dim: acting on a stale row would hit the place we just left. */
    .as-stale { opacity: .4; pointer-events: none; }
    .as-empty { padding: 28px 20px; text-align: center; color: var(--as-dim); }
    .as-card { padding: 10px 12px 10px 14px; border-bottom: 1px solid var(--as-line); cursor: default; }
    .as-card:hover { background: color-mix(in srgb, var(--theme-fg) 5%, transparent); }
    .as-card.as-here { box-shadow: inset 3px 0 var(--theme-primary); }
    .as-card.as-waiting { box-shadow: inset 3px 0 #f0a020; }
    .as-card.as-selected { background: color-mix(in srgb, var(--theme-primary) 18%, transparent); }
    .as-line { height: 22px; display: flex; align-items: center; gap: 6px; }
    .as-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
                font-weight: 600; font-size: 14px; color: var(--as-strong); }
    /* The line has a fixed height, so revealing these on hover shortens the title but moves nothing. */
    .as-actions { display: none; }
    .as-card:hover:not(.as-open) .as-actions { display: flex; }
    .as-act { flex: none; width: 24px; height: 22px; display: grid; place-items: center; border-radius: 5px;
              color: var(--as-dim); font-size: 14px; line-height: 0; }
    .as-act:hover { background: var(--as-field); color: var(--as-strong); }
    .as-act.as-danger:hover { color: var(--as-red); }
    .as-open .as-chevron { transform: rotate(180deg); }
    .as-rename { flex: 1; min-width: 0; height: 22px; padding: 0 5px; font: inherit; color: var(--as-strong);
                 background: var(--theme-bg); border: 1px solid var(--theme-primary); border-radius: 4px; outline: 0; }
    .as-meta { margin-top: 4px; display: flex; align-items: center; gap: 6px; color: var(--as-dim); font-size: 12.5px;
               white-space: nowrap; overflow: hidden; font-variant-numeric: tabular-nums; }
    .as-meta > :not(.as-model) { flex: none; }
    .as-dot::before { content: '·'; margin-right: 6px; opacity: .6; }
    /* Last and clippable, so a narrow sidebar loses the model's tail before anything else. */
    .as-model { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .as-tag { padding: 0 4px; border: 1px solid var(--as-line); border-radius: 4px; font-size: 11px; line-height: 15px; }
    /* Dimmer for v1/v2: those are copies Kiro left behind, v3 is the live one. */
    .as-old { opacity: .7; }
    /* Amber, not red: an orphan is stale, not broken, and red is the delete affordance. */
    .as-orphan { color: #c98a1b; border-color: currentColor; }
    /* On the icon's corner, ringed in the panel's colour, so it takes no room from the text. */
    .as-inuse { position: relative; }
    .as-inuse::after { content: ''; position: absolute; right: -3px; bottom: -2px; width: 6px; height: 6px; border-radius: 50%;
                       background: #3fb26f; box-shadow: 0 0 0 1.5px var(--as-tint); }
    .as-details { margin-top: 9px; user-select: text; }
    .as-buttons { display: flex; gap: 8px; margin-bottom: 10px; user-select: none; }
    .as-buttons button { height: 28px; padding: 0 12px; display: flex; align-items: center; gap: 6px; border-radius: 6px;
                         background: var(--as-field); color: var(--as-strong); }
    .as-buttons .as-primary { background: var(--theme-primary); color: #fff; }
    .as-buttons .as-danger { margin-left: auto; padding: 0 4px; background: none; color: var(--as-red); }
    .as-note { margin-bottom: 8px; color: var(--as-dim); font-style: italic; overflow-wrap: anywhere; }
    /* Yours is filled and the agent's outlined, so who said what shows before reading. */
    .as-said { margin-bottom: 8px; padding: 6px 10px 9px; display: grid; grid-template-columns: auto 1fr auto; align-items: center;
               border: 1px solid var(--as-line); border-radius: 8px; }
    .as-said.as-you { background: var(--as-field); border-color: transparent; }
    .as-said b { font-size: 12px; font-weight: 600; color: var(--as-dim); }
    .as-at { margin-left: 8px; font-size: 12px; color: var(--as-dim); font-variant-numeric: tabular-nums; }
    .as-said .as-act { grid-column: 3; margin-right: -5px; }
    .as-said p { grid-column: 1 / -1; margin: 0; display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical;
                 overflow: hidden; overflow-wrap: anywhere; }
    .as-facts { color: var(--as-dim); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
    .as-id { display: flex; align-items: center; gap: 4px; }
    /* In one column with the messages' copy buttons, whatever the id's length. */
    .as-id .as-act { margin-right: 6px; }
    .as-facts code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0; background: none; color: inherit; font-size: 11.5px; }
    .as-update { flex: none; padding: 7px 8px 7px 14px; border-top: 1px solid var(--as-line); color: var(--as-dim); font-size: 12.5px; }
    .as-update-row { min-height: 24px; display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
    .as-update-row .as-act:last-child { margin-left: auto; }
    .as-update-row .as-go + .as-act:last-child { margin-left: 0; }
    .as-ok { color: #3fb26f; }
    .as-new { color: var(--as-strong); text-decoration: underline; text-underline-offset: 2px; }
    .as-go { flex: none; margin-left: auto; height: 24px; padding: 0 10px; border-radius: 6px; background: var(--as-field); color: var(--as-strong); }
    .as-why { margin: 2px 6px 6px 20px; overflow-wrap: anywhere; user-select: text; }
    .as-ways { margin: 0 0 3px 20px; display: flex; gap: 14px; }
  `],
})
export class SessionListComponent implements OnInit, OnDestroy {
  /** Set when shown in a split pane: the list then follows its own split, not the active tab. */
  @Input() pane: BaseTabComponent | null = null
  /** The header sits level with Tabby's tab bar and continues it. */
  @Input() titleBar = false
  @Output() hide = new EventEmitter<void>()

  place: Place = { id: NO_TERMINAL, cwd: null, held: false, session: null }
  cwdParts: [string, string] = ['', '']
  sessions: AgentSession[] = []
  /** Rows after filter, search and sort; kept as a field so the template isn't rebuilding arrays. */
  visible: AgentSession[] = []
  agentCounts: { agent: string, count: number }[] = []
  agentFilter: string | null = null
  query = ''
  sort: SortKey = 'updated'
  readonly build = __PLUGIN_BUILD__
  readonly ago = ago
  readonly shortModel = shortModel
  readonly plainText = plainText
  readonly ui: Record<keyof typeof UI_ICONS, SafeHtml>
  selectedIds = new Set<string>()
  /** Rows being deleted; an agent's own CLI can take seconds. */
  deleting = new Set<string>()
  /** Row currently being renamed inline, and the title it started from. */
  editingId: string | null = null
  editingTitle = ''
  /** The expanded card, and what `asbutler show` returned for it. */
  openId: string | null = null
  last: LastTurn | null = null
  lastError: string | null = null
  /** What was just copied, for the tick that confirms it. */
  copied: string | null = null
  /** The row running in the terminal being followed, and what its agent is doing. */
  here: string | null = null
  hereState: State | null = null
  error: string | null = null
  loading = false

  /** The place `sessions` was fetched for, so staleness is a fact rather than a guess. */
  private rowsId: string = NO_TERMINAL
  /** Rows by place, so going back to a tab shows them at once instead of dimming another tab's. */
  private known = new Map<string, { sessions: AgentSession[], at: number }>()
  /** Last turns already read; a session that has moved on gets a new key. */
  private turns = new Map<string, LastTurn>()
  /** Last directory each terminal reported; see currentPlace. */
  private lastCwd = new WeakMap<object, string>()
  /** Local Windows terminals whose prompt we have read; Tabby's output scrape is ignored for them. */
  private promptTabs = new WeakSet<object>()
  /** Anchor for shift-click ranges. */
  private anchorId: string | null = null
  private pollTimer: any
  private polledAt = 0
  /** Discards responses from a query the place has already moved past. */
  private generation = 0
  private syncStarted = 0
  private syncApplied = 0
  /** The terminal being waited for, and since when. */
  private starting: { session: any, since: number } | null = null
  private agentIcons = new Map<string, SafeHtml>()
  private destroyed = new Subject<void>()
  private readonly onWindowFocus = () => this.zone.run(() => this.sync(true))

  constructor(
    private agents: AgentStatusService,
    private app: AppService,
    private config: ConfigService,
    private el: ElementRef,
    private notifications: NotificationsService,
    private platform: PlatformService,
    private sanitizer: DomSanitizer,
    private zone: NgZone,
  ) {
    // Our own constants: Angular's sanitizer would strip the svg.
    this.ui = Object.fromEntries(Object.entries(UI_ICONS)
      .map(([name, svg]) => [name, this.sanitizer.bypassSecurityTrustHtml(svg)])) as any
  }

  ngOnInit(): void {
    const top = this.pane
      ? of(this.pane.parent)
      : this.app.activeTabChange$.pipe(startWith(this.app.activeTab))
    // Follow whichever terminal has focus, so the list tracks the one you're looking at.
    top.pipe(
      switchMap(tab => tab instanceof SplitTabComponent ? tab.focusChanged$.pipe(startWith(null)) : of(null)),
      // A new terminal has no session until its shell has started.
      switchMap(() => merge(...this.terminals().map(t => t.sessionChanged$ ?? EMPTY)).pipe(startWith(null))),
      takeUntil(this.destroyed),
    ).subscribe(() => this.sync(true))
    this.agents.changed$.pipe(
      filter(terminal => terminal === this.place.terminal),
      takeUntil(this.destroyed),
    ).subscribe(() => {
      this.markRunning()
      // A turn has just begun or ended, so this row, or a new one, is out of date.
      if (this.hereState !== 'working' && !this.stale) {
        this.load()
      }
    })
    window.addEventListener('focus', this.onWindowFocus)
    this.zone.runOutsideAngular(() => { this.pollTimer = setInterval(() => this.poll(), 2000) })
  }

  ngOnDestroy(): void {
    clearInterval(this.pollTimer)
    window.removeEventListener('focus', this.onWindowFocus)
    this.destroyed.next()
  }

  isResumable(s: AgentSession): boolean {
    return !s.locked && !!this.resumeCommand(s)
  }

  rowHint(s: AgentSession): string {
    if (s.locked) {
      return 'A running agent holds this session — resuming would give it a second writer'
    }
    const command = this.resumeCommand(s)
    return command
      ? `Double-click to run in the terminal:\n${command}`
      : `asbutler offers no resume command for ${s.agent}`
  }

  /** Display ids, recomputed with the visible rows so a colliding group gets a longer window. */
  private short = new Map<string, string>()

  shortId(s: AgentSession): string {
    return this.short.get(s.id) ?? s.id.slice(0, 8)
  }

  /** The split matters: 554 messages can be 59 things you said. Absent parts are omitted. */
  breakdown(s: AgentSession): string {
    const b = s.breakdown ?? {}
    return [
      ['you', b.user], ['agent', b.agent], ['tool calls', b.toolCalls], ['thinking', b.thinking],
    ].filter(([, n]) => n !== undefined).map(([label, n]) => `${label} ${n}`).join(' · ')
  }

  agentIcon(agent: string): SafeHtml {
    if (!this.agentIcons.has(agent)) {
      this.agentIcons.set(agent, this.sanitizer.bypassSecurityTrustHtml(AGENT_ICONS[agent] ?? OTHER_AGENT_ICON))
    }
    return this.agentIcons.get(agent)!
  }

  agentName(agent: string): string {
    return agent.replace(/ Code$/, '')
  }

  trackRow(_: number, s: AgentSession): string {
    return rowKey(s)
  }

  storeHint(s: AgentSession): string {
    if (s.store === 'v1') {
      return `Kiro's v1 store — read-only here, and opening it copies the session forward`
    }
    if (s.store === 'v2') {
      return `Kiro's v2 store — opening it in v3 copies the session forward, leaving this one`
    }
    return `Kiro's ${s.store} store`
  }

  /** Rows are keyed by id *and* store: Kiro reuses ids across its v1 and v2 stores. */
  key(s: AgentSession): string {
    return rowKey(s)
  }

  /** v1 stores no title of its own — Kiro derives it from the first prompt — so asbutler refuses. */
  isRenamable(s: AgentSession): boolean {
    return s.store !== 'v1'
  }

  /** Rows on screen belong to a place we have already left, so they must not be acted on. */
  get stale(): boolean {
    return this.place.id !== this.rowsId
  }

  /** Plain click replaces the selection; cmd/ctrl toggles one; shift extends from the anchor. */
  onRowClick(s: AgentSession, event: MouseEvent): void {
    if (event.shiftKey && this.anchorId) {
      const from = this.visible.findIndex(x => this.key(x) === this.anchorId)
      const to = this.visible.findIndex(x => this.key(x) === this.key(s))
      if (from >= 0 && to >= 0) {
        const [lo, hi] = from <= to ? [from, to] : [to, from]
        this.selectedIds = new Set(this.visible.slice(lo, hi + 1).map(x => this.key(x)))
        return
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const k = this.key(s)
      this.selectedIds.has(k) ? this.selectedIds.delete(k) : this.selectedIds.add(k)
    } else {
      this.selectedIds = new Set([this.key(s)])
    }
    this.anchorId = this.key(s)
  }

  clearSelection(): void {
    this.selectedIds = new Set()
    this.anchorId = null
  }

  // Each of these clears the selection: one kept across a filter change would let Delete hit hidden rows.
  setAgentFilter(agent: string | null): void {
    this.agentFilter = agent
    this.clearSelection()
    this.applyFilter()
  }

  setQuery(query: string): void {
    this.query = query
    this.clearSelection()
    this.applyFilter()
  }

  setSort(sort: string): void {
    this.sort = sort as SortKey
    this.applyFilter()
  }

  /** Recomputed on data or filter change, so the template reads a stable array. */
  private applyFilter(): void {
    const counts = new Map<string, number>()
    for (const s of this.sessions) {
      counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1)
    }
    this.agentCounts = [...counts].map(([agent, count]) => ({ agent, count }))
    // A filter whose agent no longer has rows would hide everything with no way back.
    if (this.agentFilter && !counts.has(this.agentFilter)) {
      this.agentFilter = null
    }
    const query = this.query.trim().toLowerCase()
    this.visible = sortSessions(this.sessions.filter(s =>
      (!this.agentFilter || s.agent === this.agentFilter) &&
      (!query || `${s.title} ${s.id}`.toLowerCase().includes(query))), this.sort)
    this.short = shortIds(this.visible.map(s => s.id))
  }

  /** Reads one file, so only the card being opened pays for it. */
  async toggleDetails(s: AgentSession): Promise<void> {
    const id = this.key(s)
    this.last = null
    this.lastError = null
    this.openId = this.openId === id ? null : id
    if (!this.openId) {
      return
    }
    const turn = `${this.rowsId}\u0000${id}\u0000${s.modifiedAt}`
    if (this.turns.has(turn)) {
      this.last = this.turns.get(turn)!
      return
    }
    try {
      const last = await showLastTurn(await this.currentRunner(), s)
      this.turns.set(turn, last)
      if (this.openId === id) {
        this.last = last
      }
    } catch (e: any) {
      if (this.openId === id && isGone(e.message)) {
        this.openId = null
        this.notifications.info('That session no longer exists; refreshing the list')
        this.load()
      } else if (this.openId === id) {
        this.lastError = `Could not read the last turn: ${e.message ?? String(e)}`
      }
    }
  }

  copy(what: string, text: string): void {
    this.platform.setClipboard({ text })
    this.copied = what
    setTimeout(() => this.copied = null, 1500)
  }

  /** Prefills empty for a placeholder title, so asbutler's synthesised text is never committed. */
  startRename(s: AgentSession): void {
    this.editingId = this.key(s)
    this.editingTitle = isPlaceholderTitle(s) ? '' : s.title
    // Next tick: the input does not exist until Angular has rendered the *ngIf.
    setTimeout(() => {
      const input = this.el.nativeElement.querySelector('.as-rename') as HTMLInputElement | null
      input?.focus()
      input?.select()
    })
  }

  cancelRename(): void {
    this.editingId = null
  }

  async commitRename(s: AgentSession, raw: string): Promise<void> {
    if (this.editingId !== this.key(s)) {
      return
    }
    this.editingId = null
    const title = raw.trim()
    if (!title || title === this.editingTitle) {
      return
    }
    try {
      const runner = await this.currentRunner()
      await renameSession(runner, s, title)
      // Patch in place rather than re-querying; a directory scan costs a subprocess.
      s.title = title
    } catch (e: any) {
      this.notifications.error(`Rename failed: ${e.message ?? String(e)}`)
    }
  }

  remove(s: AgentSession): Promise<void> {
    return this.removeSessions([s])
  }

  removeSelected(): Promise<void> {
    return this.removeSessions(this.sessions.filter(s => this.selectedIds.has(this.key(s))))
  }

  /** Permanent: asbutler unlinks the file, and the JSON exposes no path for us to trash instead. */
  private async removeSessions(targets: AgentSession[]): Promise<void> {
    // Locked sessions are skipped rather than failing the batch — a live agent holds them.
    const locked = targets.filter(s => s.locked)
    const doomed = targets.filter(s => !s.locked)
    if (!doomed.length) {
      this.notifications.error('A running agent holds these sessions — stop it before deleting')
      return
    }

    // Taken before the dialog: the active tab, and with it the machine, can change while it is open.
    const rowsId = this.rowsId
    const runner = await this.currentRunner()
    const { response } = await this.platform.showMessageBox({
      type: 'warning',
      message: doomed.length === 1
        ? 'Delete this session permanently?'
        : `Delete ${doomed.length} sessions permanently?`,
      detail: this.removalDetail(doomed, locked),
      buttons: ['Cancel', 'Delete'],
      defaultId: 0,
      cancelId: 0,
    })
    if (response !== 1) {
      return
    }

    doomed.forEach(s => this.deleting.add(this.key(s)))
    try {
      let results = await asbutlerRemove(runner, doomed)
      results = await this.confirmAllWithId(runner, doomed, results)
      // Match on id: asbutler's result rows carry the id, and the store came from our call.
      const gone = new Set(results.filter(r => r.deleted).map(r => r.id))
      const removed = doomed.filter(s => gone.has(s.id))
      removed.forEach(s => this.selectedIds.delete(this.key(s)))
      this.dropRows(rowsId, removed)

      const failed = results.filter(r => !r.deleted)
      if (failed.length) {
        throw new Error(failed[0].error ?? 'asbutler reported the session was not deleted')
      }
    } catch (e: any) {
      this.notifications.error(`Delete failed: ${e.message ?? String(e)}`)
    } finally {
      doomed.forEach(s => this.deleting.delete(this.key(s)))
    }
  }

  /**
   * Kiro deletes v1 conversations by id, so one id saved in several cwds can only go together;
   * asbutler refuses until told so. Ask, showing its own list of what else goes, then retry.
   */
  private async confirmAllWithId(
    runner: Runner,
    doomed: AgentSession[],
    results: RemoveResult[],
  ): Promise<RemoveResult[]> {
    const blocked = results.filter(r => !r.deleted && needsAllWithId(r.error))
    if (!blocked.length) {
      return results
    }
    const { response } = await this.platform.showMessageBox({
      type: 'warning',
      message: 'This session is saved in more than one directory',
      detail: [
        ...blocked.map(r => r.error ?? ''),
        '',
        'Kiro can only delete all of them together. This cannot be undone.',
      ].join('\n'),
      buttons: ['Cancel', 'Delete all'],
      defaultId: 0,
      cancelId: 0,
    })
    const ids = new Set(blocked.map(r => r.id))
    if (response !== 1) {
      // Cancelling is not a failure; drop them from the result so no error toast follows.
      return results.filter(r => !ids.has(r.id))
    }
    const retried = await asbutlerRemove(runner, doomed.filter(s => ids.has(s.id)), true)
    return [...results.filter(r => !ids.has(r.id)), ...retried]
  }

  private removalDetail(doomed: AgentSession[], locked: AgentSession[]): string {
    const lines = doomed.length === 1
      ? [`${doomed[0].agent} · ${doomed[0].messageCount} msgs · ${doomed[0].sizeHuman}`,
         doomed[0].title || doomed[0].id]
      : [`${doomed.reduce((n, s) => n + s.messageCount, 0)} messages, ` +
         `${humanSize(doomed.reduce((n, s) => n + s.fileSize, 0))} total`,
         ...doomed.slice(0, 6).map(s => `· ${this.shortId(s)}  ${s.title || '(untitled)'}`),
         ...(doomed.length > 6 ? [`· …and ${doomed.length - 6} more`] : [])]
    if (locked.length) {
      lines.push('', `${locked.length} held by a running agent will be skipped.`)
    }
    return [...lines, '', 'This cannot be undone.'].join('\n')
  }

  /** Types into the current terminal, never spawns — ADR-0001 D7. */
  async resume(s: AgentSession): Promise<void> {
    const command = this.resumeCommand(s)
    if (s.locked || !command) {
      this.notifications.error(this.rowHint(s))
      return
    }

    const tab = this.terminals().find(t => t.session?.supportsWorkingDirectory?.())
    const session = tab?.session
    if (!session) {
      this.notifications.error('No terminal in this tab to run it in')
      return
    }

    // Never queue input behind a running command — it would fire later, whenever that finishes.
    const busy = await session.getChildProcesses?.().catch(() => []) ?? []
    if (busy.length) {
      this.notifications.error(`${busy[0].command ?? 'A command'} is still running in that terminal`)
      return
    }

    // CR, not LF: that is what Enter sends. PowerShell treats a bare LF as a continuation.
    if (tab.sendInput) {
      tab.sendInput(command + '\r')
    } else {
      session.write(Buffer.from(command + '\r'))
    }
    this.agents.of(tab)?.resuming(this.key(s))
    // The click took the keyboard; the agent about to start needs it.
    tab.frontend?.focus?.()
  }

  /** asbutler owns the per-agent syntax and store disambiguation; we only quote it. asbutler#5 */
  private resumeCommand(s: AgentSession): string | null {
    return resumeLine(s)
  }

  private get bin(): string {
    return this.config.store.agentSessions?.binary || 'asbutler'
  }

  /** preventDefault, or Electron navigates the app window away from Tabby itself. */
  openReleases(event: Event): void {
    event.preventDefault()
    this.platform.openExternal('https://github.com/aleck31/agent-session-butler/releases')
  }

  open(url: string): void {
    this.platform.openExternal(url)
  }

  get butler(): Butler | undefined {
    return butlers.get(this.place.machine!)
  }

  /** What the row at the bottom has to say about this machine's asbutler, if anything. */
  get notice(): Butler | null {
    const b = this.butler
    return b && (b.phase || b.version?.latest && b.version.latest !== localStorage.getItem(SKIP_KEY + this.place.machine)) ? b : null
  }

  skipUpdate(): void {
    localStorage.setItem(SKIP_KEY + this.place.machine, this.butler!.version!.latest!)
  }

  private async askVersion(again: boolean): Promise<void> {
    const { machine, session } = this.place
    if (!machine) {
      return
    }
    const b: Butler = butlers.get(machine) ?? { version: null, askedAt: 0 }
    if (b.phase || !again && Date.now() - b.askedAt < VERSION_MS) {
      return
    }
    b.askedAt = Date.now()
    butlers.set(machine, b)
    try {
      b.version = await asbutlerVersion(await this.runnerFor(session))
    } catch {
      // The list, asked at the same time, says what is wrong.
    }
  }

  /** In the background, never typed into the terminal: an agent is often running there. */
  async update(): Promise<void> {
    // Taken before the dialog, like a delete's.
    const b = this.butler!
    const { machine } = this.place
    const { current, latest } = b.version!
    const runner = await this.currentRunner()
    const { response } = await this.platform.showMessageBox({
      type: 'warning',
      message: `Update asbutler on ${runner.where}?`,
      detail: `Runs "asbutler update"${runner.remote ? ' there' : ''}, which replaces the program: ${current} → ${latest}.`,
      buttons: ['Cancel', 'Update'],
      defaultId: 1,
      cancelId: 0,
    })
    if (response !== 1 || b.phase) {
      return
    }
    b.phase = 'updating'
    try {
      b.version = await updateAsbutler(runner, current)
      b.phase = 'done'
      setTimeout(() => b.phase = undefined, DONE_MS)
      if (this.place.machine === machine) {
        this.load()
      }
    } catch (e: any) {
      b.phase = 'failed'
      b.reason = e.message ?? String(e)
    }
  }

  /** Which machine asbutler runs on, shown so a wrong host or a hang is never silent. */
  get transport(): string | null {
    const { cwd, session } = this.place
    return cwd && session?.ssh ? `on ${remoteName(session)}` : null
  }

  get remoteAddress(): string {
    const { user, host, port } = this.place.session?.ssh?.profile?.options ?? {}
    return `${this.transport}\n${user ? user + '@' : ''}${host}${port && port !== 22 ? ':' + port : ''}`
  }

  /** Kept out of the template: prose with apostrophes needs double escaping through the TS literal. */
  get noCwdMessage(): string {
    switch (this.place.id) {
      case NO_TERMINAL: return 'No terminal in this tab'
      case STARTING: return 'Waiting for the terminal…'
      default: return 'This terminal reports no working directory'
    }
  }

  get emptyMessage(): string {
    if (this.sessions.length) {
      return 'No session matches'
    }
    return this.place.cwd ? 'No sessions for this directory' : ''
  }

  private markRunning(): void {
    const agents = this.stale ? undefined : this.agents.of(this.place.terminal)
    const row = agents?.session(this.sessions, s => this.key(s))
    this.here = row ? this.key(row) : null
    this.hereState = agents?.state ?? null
  }

  refresh(): void {
    this.askVersion(true)
    this.load()
  }

  /**
   * Catches a plain `cd`, which leaves at least a new prompt. Anything quiet, or busy with an agent, is
   * left alone, and nothing is redrawn unless the place changed: this runs all day on battery.
   */
  private async poll(): Promise<void> {
    const terminal = this.terminals()[0]
    if (!document.hasFocus() || this.agents.of(terminal)?.running || !this.agents.printedSince(terminal, this.polledAt)) {
      return
    }
    this.polledAt = Date.now()
    const next = await this.currentPlace()
    if (next.id !== this.place.id || next.held !== this.place.held) {
      this.zone.run(() => this.sync())
    }
  }

  /** Only re-queries when the place changed, or on `returning` to it with rows gone old: each call costs a scan. */
  private async sync(returning = false): Promise<void> {
    const run = ++this.syncStarted
    const next = await this.currentPlace()
    // Reads overlap when tabs switch quickly; an older one must not undo a newer one.
    if (run < this.syncApplied) {
      return
    }
    this.syncApplied = run

    if (next.id === NO_DIRECTORY) {
      if (this.starting?.session !== next.session) {
        this.starting = { session: next.session, since: Date.now() }
      }
      if (Date.now() - this.starting.since < START_MS) {
        next.id = STARTING
        setTimeout(() => this.sync(), 250)
      }
    }

    const moved = next.id !== this.place.id
    this.place = next
    this.markRunning()
    if (moved) {
      this.cwdParts = next.cwd ? splitCwd(next.cwd, next.session?.ssh ? '' : homedir()) : ['', '']
      // These belong to the directory they were made in; a plain refresh keeps them.
      this.clearSelection()
      this.cancelRename()
      this.openId = null
      this.query = ''
      this.error = null
      // Whatever is in flight answers for the place just left.
      this.generation++
      this.loading = false
    }
    if (next.id === NO_TERMINAL || next.id === STARTING) {
      // On a Settings tab, say, the rows stay, inert, ready for the way back.
      return
    }
    if (next.id === NO_DIRECTORY) {
      this.showRows(next.id, [])
      return
    }

    const known = this.known.get(next.id)
    if (moved && known) {
      this.showRows(next.id, known.sessions)
    }
    if (moved ? !known || Date.now() - known.at > FRESH_MS : returning && known && Date.now() - known.at > FRESH_MS) {
      this.load()
    }
  }

  private async load(): Promise<void> {
    const { id, cwd, session } = this.place
    if (!cwd) {
      return
    }
    this.askVersion(false)
    const generation = ++this.generation
    this.error = null
    this.loading = true
    try {
      const sessions = await listSessions(await this.runnerFor(session), cwd)
      this.known.set(id, { sessions, at: Date.now() })
      if (generation === this.generation) {
        this.showRows(id, sessions)
      }
    } catch (e: any) {
      if (generation === this.generation) {
        this.error = e.message ?? String(e)
        this.known.delete(id)
        this.showRows(id, [])
      }
    } finally {
      if (generation === this.generation) {
        this.loading = false
      }
    }
  }

  private showRows(id: string, sessions: AgentSession[]): void {
    this.rowsId = id
    this.sessions = sessions
    this.applyFilter()
    this.markRunning()
  }

  /**
   * Takes deleted rows out of the place they were deleted from, on screen or not. By key: a refresh
   * during the delete has replaced the row objects.
   */
  private dropRows(id: string, removed: AgentSession[]): void {
    const gone = new Set(removed.map(rowKey))
    const known = this.known.get(id)
    if (known) {
      known.sessions = known.sessions.filter(s => !gone.has(rowKey(s)))
    }
    if (id === this.rowsId) {
      this.showRows(id, this.sessions.filter(s => !gone.has(rowKey(s))))
      // A listing already running may have read the sessions before they were deleted.
      if (this.loading) {
        this.load()
      }
    }
  }

  /** The focused terminal, else any other in the tab — never the pane this list may sit in. */
  private terminals(): any[] {
    const top: any = this.pane ? this.pane.parent : this.app.activeTab
    if (!(top instanceof SplitTabComponent)) {
      return top ? [top] : []
    }
    const focused = top.getFocusedTab()
    return focused && focused !== this.pane
      ? [focused]
      : top.getAllTabs().filter(t => t !== this.pane)
  }

  private currentRunner(): Promise<Runner> {
    return this.runnerFor(this.place.session)
  }

  /**
   * asbutler must run where the sessions are. An SSH shell holds its SSHSession on
   * `.ssh`, whose `.ssh` is the live russh client — duck-typed, since the class name
   * does not survive minification.
   */
  private async runnerFor(session: any): Promise<Runner> {
    const client = sshClient(session)
    if (client) {
      return remoteRunner(client, remoteName(session))
    }
    const path = await childPath()
    const bin = resolveBinary(this.bin, path)
    if (!bin) {
      throw new Error(
        `asbutler is not installed on this machine — '${this.bin}' is not on ` +
        `${IS_WINDOWS ? 'your PATH' : 'your login-shell PATH'} (or ${SEARCH_DIRS.join(', ')}). ` +
        `Set agentSessions.binary in config.yaml if it lives elsewhere.`,
      )
    }
    return localRunner(bin, path)
  }

  /**
   * The focused terminal's directory, or the last one *that same terminal* reported. Windows has no
   * reliable cwd API: Tabby scrapes all output, so an agent printing a path moves it. A local
   * Windows terminal is therefore read from its prompt line; once it has shown a prompt, Tabby's
   * guess is never used for it. Held per terminal, never across them — inheriting another one's
   * directory would be a confident wrong answer (ADR-0001 D5).
   */
  private async currentPlace(): Promise<Place> {
    const none: Place = { id: NO_TERMINAL, cwd: null, held: false, session: null }
    for (const tab of this.terminals()) {
      const session = tab.session
      // Every terminal has it, session or not; a Settings tab does not.
      if (tab.sessionChanged$) {
        none.id = NO_DIRECTORY
        none.session = session
      }
      if (!session) {
        continue
      }
      if (!session.supportsWorkingDirectory?.()) {
        continue
      }
      const fromPrompt = IS_WINDOWS && !sshClient(session) ? promptCwd(cursorLine(tab)) : null
      if (fromPrompt) {
        this.promptTabs.add(tab)
      }
      const guess = fromPrompt ?? (this.promptTabs.has(tab) ? null : await session.getWorkingDirectory())
      const reported = guess && isTrustedCwd(guess) ? guess : null
      const cwd = reported ?? this.lastCwd.get(tab)
      if (cwd) {
        this.lastCwd.set(tab, cwd)
        const profile = session.ssh ? session.ssh.profile ?? {} : undefined
        return { id: placeKey(cwd, profile), machine: placeKey('', profile), cwd, held: !reported, session, terminal: tab }
      }
    }
    return none
  }
}

/** The connection's name in Tabby: an address says little about which machine it is. */
function remoteName(session: any): string {
  const profile = session.ssh.profile
  return profile?.name || profile?.options?.host || 'the remote host'
}

/** An SSH shell holds its SSHSession on `.ssh`, whose `.ssh` is the live russh client. */
function sshClient(session: any): any {
  const client = session?.ssh?.ssh
  return client?.openSessionChannel && client?.activateChannel ? client : null
}

/** Text of the logical line under the cursor, joining rows the terminal soft-wrapped. */
function cursorLine(tab: any): string | null {
  const buffer = tab.frontend?.xterm?.buffer?.active
  if (!buffer) {
    return null
  }
  let y = buffer.baseY + buffer.cursorY
  let text = buffer.getLine(y)?.translateToString(true) ?? ''
  while (y > 0 && buffer.getLine(y)?.isWrapped) {
    y--
    text = (buffer.getLine(y)?.translateToString(false) ?? '') + text
  }
  return text
}
