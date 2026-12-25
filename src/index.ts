import { CommonModule } from '@angular/common'
import { Injectable, NgModule } from '@angular/core'
import {
  AppService,
  ConfigProvider,
  HotkeyDescription,
  HotkeyProvider,
  SplitTabComponent,
  TabsService,
  ToolbarButton,
  ToolbarButtonProvider,
} from 'tabby-core'

import { AgentStatusService, NEXT_WAITING_HOTKEY } from './agentStatus.service'
import { DEFAULT_PANE_WIDTH_PX } from './paneWidth'
import { SessionListComponent } from './sessionList.component'
import { SessionPaneComponent } from './sessionPane.component'
import { SidebarComponent } from './sidebar.component'
import { SidebarService } from './sidebar.service'

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor">
  <rect x="1" y="2" width="8" height="12" rx="1" opacity=".55"/>
  <rect x="10.5" y="2" width="4.5" height="12" rx="1" opacity=".9"/>
</svg>`

@Injectable()
export class AgentSessionsButtonProvider extends ToolbarButtonProvider {
  constructor(
    private app: AppService,
    private tabs: TabsService,
    private sidebar: SidebarService,
  ) {
    super()
  }

  provide(): ToolbarButton[] {
    return [{
      icon: ICON,
      title: 'Agent Sessions',
      weight: 5,
      click: () => { this.sidebar.toggle() || this.togglePane() },
    }]
  }

  /** Fallback built on Tabby's public API alone, for when the sidebar finds no place to go. */
  private async togglePane(): Promise<void> {
    const top = this.app.activeTab
    if (!(top instanceof SplitTabComponent)) {
      return
    }

    const existing = top.getAllTabs().find(t => t instanceof SessionPaneComponent)
    if (existing) {
      existing.destroy()
      return
    }

    const relative = top.getFocusedTab() ?? top.getAllTabs()[0] ?? null
    const panel = this.tabs.create({ type: SessionPaneComponent })
    await top.addTab(panel, relative, 'r')
    // Width is the pane's own business — it has to hold it across window resizes.
  }
}

/** Needs asbutler >= 0.8.7; set an absolute path here if it's not on PATH. */
@Injectable()
export class AgentSessionsConfigProvider extends ConfigProvider {
  defaults = {
    agentSessions: {
      binary: 'asbutler',
      /** px; dragging the sidebar's edge saves it here. */
      width: DEFAULT_PANE_WIDTH_PX,
    },
    hotkeys: { [NEXT_WAITING_HOTKEY]: [] },
  }
}

@Injectable()
export class AgentSessionsHotkeyProvider extends HotkeyProvider {
  async provide(): Promise<HotkeyDescription[]> {
    return [{ id: NEXT_WAITING_HOTKEY, name: 'Agent Sessions: go to the next agent waiting for you' }]
  }
}

@NgModule({
  imports: [CommonModule],
  declarations: [SessionListComponent, SessionPaneComponent, SidebarComponent],
  providers: [
    { provide: ToolbarButtonProvider, useClass: AgentSessionsButtonProvider, multi: true },
    { provide: ConfigProvider, useClass: AgentSessionsConfigProvider, multi: true },
    { provide: HotkeyProvider, useClass: AgentSessionsHotkeyProvider, multi: true },
  ],
})
export default class AgentSessionsModule {
  /** Injected so they exist at startup: one restores an open sidebar, the other listens to every terminal. */
  constructor(_sidebar: SidebarService, _status: AgentStatusService) { }
}

export { SessionPaneComponent }
