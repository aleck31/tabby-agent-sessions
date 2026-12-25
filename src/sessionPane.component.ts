import { Component, ElementRef, Injector } from '@angular/core'
import { BaseTabComponent, SplitTabComponent } from 'tabby-core'

import { PaneWidth } from './paneWidth'

/** The list in a split pane, for a Tabby whose window layout has no place for the sidebar. ADR-0001 D1. */
@Component({
  selector: 'agent-session-pane',
  template: `<agent-session-list [pane]="this" (hide)="destroy()"></agent-session-list>`,
  styles: [':host { display: block; height: 100%; }'],
})
export class SessionPaneComponent extends BaseTabComponent {
  /** Pixel width inside Tabby's fractional split model; all of it lives in PaneWidth. */
  private width = new PaneWidth(
    this,
    this.el.nativeElement,
    this.config.store.agentSessions?.width,
  )

  constructor(injector: Injector, private el: ElementRef) {
    super(injector)
    this.setTitle('Agent Sessions')
  }

  ngOnInit(): void {
    if (this.parent instanceof SplitTabComponent) {
      // A drag re-pins to the width it settled on, rather than reverting to proportional.
      this.subscribeUntilDestroyed(this.parent.splitAdjusted$, () => this.width.adopt())
    }
    this.width.attach()
  }

  ngOnDestroy(): void {
    this.width.detach()
    super.ngOnDestroy()
  }
}
