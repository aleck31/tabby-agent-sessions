import { Component, ElementRef, EventEmitter, NgZone, OnInit, Output } from '@angular/core'
import { ConfigService } from 'tabby-core'

import { IS_WINDOWS } from './asbutler'
import { DEFAULT_PANE_WIDTH_PX } from './paneWidth'

const MIN_WIDTH_PX = 260

/** The list as a column of Tabby's window, beside every tab. ADR-0001 D1. */
@Component({
  selector: 'agent-session-sidebar',
  template: `
    <div class="as-grip" title="Drag to resize" (pointerdown)="resize($event)"></div>
    <div class="as-controls" *ngIf="underWindowControls"></div>
    <agent-session-list [titleBar]="besideTabBar && !underWindowControls" (hide)="hide.emit()"></agent-session-list>
  `,
  styles: [`
    :host { position: relative; flex: none; height: 100%; min-width: 260px; max-width: 60vw;
            display: flex; flex-direction: column;
            border-left: 1px solid color-mix(in srgb, var(--theme-fg) 20%, var(--theme-bg)); }
    agent-session-list { flex: 1; }
    .as-grip { position: absolute; left: -4px; top: 0; bottom: 0; width: 8px; cursor: ew-resize; z-index: 5; }
    .as-grip:hover, .as-grip:active { background: linear-gradient(90deg, transparent 3px, var(--theme-primary) 3px 5px, transparent 5px); }
    /* Height and colour of Tabby's tab bar, which it continues. */
    .as-controls { flex: none; height: 38px; -webkit-app-region: drag; background: var(--theme-bg-more-2); }
  `],
})
export class SidebarComponent implements OnInit {
  @Output() hide = new EventEmitter<void>()

  constructor(
    private config: ConfigService,
    private el: ElementRef<HTMLElement>,
    private zone: NgZone,
  ) { }

  /** Windows draws its window buttons over the top right corner when the tab bar is the title bar. */
  get underWindowControls(): boolean {
    return IS_WINDOWS && this.config.store.appearance.frame === 'thin' && this.besideTabBar
  }

  get besideTabBar(): boolean {
    return this.config.store.appearance.tabsLocation === 'top'
  }

  ngOnInit(): void {
    const width = this.config.store.agentSessions?.width ?? DEFAULT_PANE_WIDTH_PX
    // <= 1 is a fraction of the window, as early versions stored it.
    this.el.nativeElement.style.width = `${width <= 1 ? width * window.innerWidth : width}px`
  }

  /** Outside Angular until the drag ends: each move would otherwise check the whole app. */
  resize(down: PointerEvent): void {
    const host = this.el.nativeElement
    const grip = down.target as HTMLElement
    const from = host.offsetWidth
    grip.setPointerCapture(down.pointerId)
    this.zone.runOutsideAngular(() => {
      const move = (e: PointerEvent) => {
        host.style.width = `${Math.max(MIN_WIDTH_PX, from + down.clientX - e.clientX)}px`
      }
      const end = () => {
        grip.removeEventListener('pointermove', move)
        const width = host.offsetWidth
        if (width !== from) {
          host.style.width = `${width}px`
          this.zone.run(() => {
            this.config.store.agentSessions.width = width
            this.config.save()
          })
        }
      }
      grip.addEventListener('pointermove', move)
      grip.addEventListener('lostpointercapture', end, { once: true })
    })
  }
}
