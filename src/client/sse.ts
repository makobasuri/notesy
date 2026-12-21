/**
 * EventSource wrapper (PLAN §7, batch 3).
 *
 * Connects to /api/events, forwards every server event, and reports
 * connection state for the topbar indicator. EventSource auto-reconnects on
 * its own; after a disconnect some events may have been missed, so the first
 * `open` that follows a down period asks the app for a full resync.
 */
import type { ServerEvent } from '../shared/types.js';

export interface EventsHandlers {
  onEvent(event: ServerEvent): void;
  /** false = stream down (auto-retry in progress); true = (re)connected. */
  onConnectionChange(connected: boolean): void;
  /** Fires on reconnect after a disconnect — clients should resync. */
  onResync(): void;
}

export interface EventStream {
  close(): void;
}

export function connectEvents(handlers: EventsHandlers): EventStream {
  const source = new EventSource('/api/events');
  let connected = false;
  let everConnected = false;

  source.onopen = () => {
    connected = true;
    handlers.onConnectionChange(true);
    if (everConnected) handlers.onResync();
    everConnected = true;
  };

  source.onerror = () => {
    connected = false;
    handlers.onConnectionChange(false);
    // EventSource retries on its own; onopen fires when it gets through.
  };

  source.onmessage = (message: MessageEvent<string>) => {
    try {
      handlers.onEvent(JSON.parse(message.data) as ServerEvent);
    } catch {
      // Malformed frame — the next event (or resync) recovers.
    }
  };

  return {
    close: () => {
      source.close();
    },
  };
}
