import { RootUrl } from '../shared/constants';
import { auth } from '../shared/services/auth';
import { Frame } from '../shared/services/frame';
import { frame, runtime } from '../shared/services/messaging';
import { storage, StorageKeys } from '../shared/services/storage';
import { getEmptyLaunchVariables } from '../shared/types/events';
import { createElementId } from '../shared/utils/dom';
import { removeQueryParam } from '../shared/utils/url';

export class SidepanelFrame extends Frame {
  static readonly ElementId = {
    FRAME: createElementId('SidepanelFrame'),
  };

  private readonly tabId: number;

  constructor(container: HTMLElement, tabId: number, appId: string | null) {
    const initialPath = appId ? `/agents/${appId}/run` : '/';

    super({
      id: SidepanelFrame.ElementId.FRAME,
      src: `${RootUrl}${initialPath}?__displayContext=extension&__controlledAuth=1`,
      container,
    });

    this.tabId = tabId;

    // Add frame styles
    this.element.style.cssText = `
      width: 100%;
      height: 100%;
      border: none;
      overflow: hidden;
    `;

    this.setupEventListeners();
  }

  private setupEventListeners(): void {
    const frameSource = () => this.element.contentWindow;

    // Listen for view loaded event so we can sync auth
    frame.listen(
      'remote/loaded',
      async () => {
        this.setLoaded(true);
        // Send auth token if available
        const token = await storage.get('AUTH_TOKEN');

        frame.send(SidepanelFrame.ElementId.FRAME, 'auth/token_changed', {
          authToken: token || '',
        });

        // Request the current URL from the page on load so we can show suggested
        // apps
        chrome.tabs.query(
          { active: true, currentWindow: true },
          async (tabs) => {
            if (tabs.length > 0 && tabs[0].id) {
              try {
                await chrome.tabs.sendMessage(tabs[0].id, {
                  type: '@@mindstudio/remote/request_current_url',
                  _MindStudioEvent: '@@mindstudio/remote/request_current_url',
                });
              } catch {
                //
              }
            }
          },
        );
      },
      frameSource,
    );

    // Because we need to get the launch variables from the page, we need to
    // ask the content script to get them for us and then send them back
    frame.listen(
      'remote/request_launch_variables',
      async () => {
        console.info(
          '[MindStudio][Sidepanel] Sidepanel frame requested launch variables for current page',
        );

        chrome.tabs.query(
          { active: true, currentWindow: true },
          async (tabs) => {
            if (tabs.length > 0 && tabs[0].id) {
              console.info(
                `[MindStudio][Sidepanel] Sending launch variable request to content script on tab: ${tabs[0].id}`,
              );
              try {
                await chrome.tabs.sendMessage(tabs[0].id, {
                  type: '@@mindstudio/remote/request_launch_variables',
                  _MindStudioEvent:
                    '@@mindstudio/remote/request_launch_variables',
                });
              } catch (err) {
                console.info(
                  '[MindStudio][Sidepanel] Failed to get launch variables from tab, sending default',
                  err,
                );

                frame.send(
                  SidepanelFrame.ElementId.FRAME,
                  'remote/resolved_launch_variables',
                  {
                    launchVariables: getEmptyLaunchVariables(),
                  },
                );
              }
            }
          },
        );
      },
      frameSource,
    );

    runtime.listen('launcher/resolved_launch_variables', (payload) => {
      console.info(
        '[MindStudio][Sidepanel] Received launch variables for current page, sending to history frame',
      );
      const { launchVariables } = payload;
      frame.send(
        SidepanelFrame.ElementId.FRAME,
        'remote/resolved_launch_variables',
        {
          launchVariables,
        },
      );
    });

    // If we already have a sidepanel open, just listen for events and pass
    // them along if we receive them
    runtime.listen('player/launch_worker', ({ appId }, sender) => {
      if (sender?.tab?.id !== this.tabId) {
        return;
      }

      console.info(
        '[MindStudio][Sidepanel] Already-open side panel received launch event, forwarding to remote',
        { appId },
      );
      frame.send(SidepanelFrame.ElementId.FRAME, 'remote/navigate/app', {
        appId,
      });
    });

    // Handle close events. If we are able to receive this event here, that
    // means the side panel is open, so we can assume the event means to close
    // it. The backgrounds script will, at the same time, be attempting to open
    // a new side panel. So we need to close it after a brief delay to make sure
    // this event wins.
    runtime.listen('sidepanel/toggle', (_, sender) => {
      if (sender?.tab?.id !== this.tabId) {
        return;
      }

      setTimeout(() => window.close(), 50);
    });

    runtime.listen('launcher/current_url_updated', (payload, sender) => {
      if (sender?.tab?.id !== this.tabId) {
        return;
      }

      const { url, faviconUrl } = payload;
      frame.send(
        SidepanelFrame.ElementId.FRAME,
        'remote/resolved_current_url',
        {
          url,
          faviconUrl,
        },
      );
    });

    // Listen for organization ID changes from the remote frame (the user
    // manually changing their organization from the menu)
    frame.listen(
      'auth/organization_id_changed',
      async (payload) => {
        const { organizationId } = payload;
        const currentOrganizationId = await storage.get(
          'SELECTED_ORGANIZATION',
        );
        if (organizationId !== currentOrganizationId) {
          await storage.set('SELECTED_ORGANIZATION', organizationId);
        }
      },
      frameSource,
    );

    // Handle extension settings
    frame.listen(
      'remote/request_settings',
      async () => {
        const isDockHidden = await storage.get('LAUNCHER_HIDDEN');
        const suggestedAppsHidden = await storage.get('SUGGESTED_APPS_HIDDEN');
        frame.send(SidepanelFrame.ElementId.FRAME, 'remote/resolved_settings', {
          showDock: !isDockHidden,
          showSuggestions: !suggestedAppsHidden,
        });
      },
      frameSource,
    );

    frame.listen(
      'remote/update_settings',
      async (payload) => {
        await storage.set('LAUNCHER_HIDDEN', !payload.showDock);
        await storage.set('SUGGESTED_APPS_HIDDEN', !payload.showSuggestions);
      },
      frameSource,
    );

    // Handle logout
    frame.listen(
      'remote/logout',
      async () => {
        await auth.logout();
        window.close();
      },
      frameSource,
    );

    // Forward event to runtime to reload apps
    frame.listen(
      'remote/reload_apps',
      () => {
        runtime.send('remote/reload_apps', undefined);
      },
      frameSource,
    );

    // Listen for auth token changes
    storage.onChange('AUTH_TOKEN', async (token) => {
      if (token && this.isReady()) {
        frame.send(SidepanelFrame.ElementId.FRAME, 'auth/token_changed', {
          authToken: token,
        });
      }
    });

    // Listen for passthrough cache events
    frame.listen(
      'remote/store_cached_value',
      async ({ key, value }) => {
        await chrome.storage.local.set({
          [`${StorageKeys.REMOTE_CACHE_PREFIX}_${key}`]: value,
        });
      },
      frameSource,
    );
    frame.listen(
      'remote/remove_cached_value',
      async ({ key }) => {
        await chrome.storage.local.remove(
          `${StorageKeys.REMOTE_CACHE_PREFIX}_${key}`,
        );
      },
      frameSource,
    );
    frame.listen(
      'remote/request_cache',
      async () => {
        // Load the full cache
        const result = await chrome.storage.local.get();

        // Filter down into only prefixed keys
        const resolvedResult = Object.keys(result).reduce(
          (acc: { [index: string]: any }, cur) => {
            if (cur.startsWith(StorageKeys.REMOTE_CACHE_PREFIX)) {
              acc[cur.replace(`${StorageKeys.REMOTE_CACHE_PREFIX}_`, '')] =
                result[cur];
            }
            return acc;
          },
          {},
        );

        frame.send(SidepanelFrame.ElementId.FRAME, 'remote/resolved_cache', {
          cache: resolvedResult,
        });
      },
      frameSource,
    );
  }

  protected onFrameLoad(): void {
    console.info('[MindStudio][Sidepanel] Frame loaded');
  }

  reset(): void {
    console.info('[MindStudio][Sidepanel] Resetting frame');
    this.setLoaded(false);
    const cleanedUrl = removeQueryParam(this.element.src, 'version');
    this.element.src = this.appendVersionToUrl(cleanedUrl);
  }
}
