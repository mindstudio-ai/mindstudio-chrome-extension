import { RootUrl } from '../constants';
import { Events } from '../../shared/types/events';

const allowedOrigin = new URL(RootUrl).origin;

type Handler<T> = (
  payload: T,
  sender?: chrome.runtime.MessageSender,
) => void | Promise<void>;

// Simple message bus for runtime messages
export const runtime = {
  send<K extends keyof Events>(type: K, payload: Events[K]): Promise<void> {
    return chrome.runtime
      .sendMessage({
        _MindStudioEvent: `@@mindstudio/${type}`,
        payload,
      })
      .catch((error) => {
        console.error('[MindStudio][Messaging] Runtime message failed:', {
          type,
          error,
        });
        throw error;
      });
  },

  listen<K extends keyof Events>(type: K, handler: Handler<Events[K]>) {
    const listener = (message: any, sender: chrome.runtime.MessageSender) => {
      if (message._MindStudioEvent === `@@mindstudio/${type}`) {
        handler(message.payload, sender);
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  },
};

// Frame messaging
export const frame = {
  send<K extends keyof Events>(
    frameId: string,
    type: K,
    payload?: Events[K],
  ): void {
    const frame = document.getElementById(frameId) as HTMLIFrameElement;
    if (!frame?.contentWindow) {
      console.error('[MindStudio][Messaging] Frame not found:', frameId);
      return;
    }

    frame.contentWindow.postMessage(
      {
        _MindStudioEvent: `@@mindstudio/${type}`,
        payload,
      },
      allowedOrigin,
    );
  },

  listen<K extends keyof Events>(
    type: K,
    handler: Handler<Events[K]>,
    expectedSource?: () => MessageEventSource | null,
  ) {
    const listener = (event: MessageEvent) => {
      if (event.origin !== allowedOrigin) {
        return;
      }

      if (expectedSource) {
        const source = expectedSource();
        if (!source || event.source !== source) {
          return;
        }
      }

      const { data } = event;
      if (data?._MindStudioEvent === `@@mindstudio/${type}`) {
        handler(data.payload);
      }
    };

    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  },
};
