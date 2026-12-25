import { ApplicationRef, ComponentRef, EnvironmentInjector, Injectable, createComponent } from '@angular/core'
import { AppService } from 'tabby-core'

import { SidebarComponent } from './sidebar.component'

/** Per machine and not in config.yaml, so opening the sidebar never triggers a config save. */
const OPEN_KEY = 'tabby-agent-sessions:sidebar-open'

/**
 * Tabby has no sidebar API, so this appends one element to the row its window is laid out in.
 * That row is the only piece of Tabby's DOM relied on. ADR-0001 D1.
 */
@Injectable({ providedIn: 'root' })
export class SidebarService {
  private ref: ComponentRef<SidebarComponent> | null = null

  constructor(
    private appRef: ApplicationRef,
    private injector: EnvironmentInjector,
    app: AppService,
  ) {
    app.ready$.subscribe(() => {
      if (localStorage.getItem(OPEN_KEY)) {
        this.show()
      }
    })
  }

  /** False when this Tabby has no such row; the caller then falls back to a split pane. */
  toggle(): boolean {
    if (this.ref) {
      this.close()
      return true
    }
    return this.show()
  }

  private show(): boolean {
    const row = document.querySelector('app-root > .window')
    if (!row) {
      console.warn('[tabby-agent-sessions] app-root > .window not found; using a split pane')
      return false
    }
    this.ref = createComponent(SidebarComponent, { environmentInjector: this.injector })
    this.ref.instance.hide.subscribe(() => this.close())
    this.appRef.attachView(this.ref.hostView)
    row.appendChild(this.ref.location.nativeElement)
    localStorage.setItem(OPEN_KEY, '1')
    return true
  }

  private close(): void {
    // destroy() leaves an element that was inserted by hand in the page.
    this.ref?.location.nativeElement.remove()
    this.ref?.destroy()
    this.ref = null
    localStorage.removeItem(OPEN_KEY)
  }
}
