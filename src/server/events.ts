/**
 * In-process pub/sub for SSE (PLAN §2 module map, §7).
 *
 * The hub knows nothing about documents: every subscriber registers a
 * `canSee(docId)` predicate built by app.ts (private docs → owner only), so
 * visibility filtering happens at publish time, per subscriber. Single
 * process, single source of truth — no queue, no persistence; a client that
 * was disconnected refetches on reconnect (PLAN §7).
 */
import type { ServerEvent } from '../shared/types.js';

export interface EventSubscriber {
  /** Deliver one event to this subscriber. */
  send(event: ServerEvent): void;
  /** false → the event is not delivered to this subscriber. */
  canSee(docId: string): boolean;
}

export interface EventHub {
  publish(event: ServerEvent): void;
  /** Register a subscriber; returns the unsubscribe function. */
  subscribe(subscriber: EventSubscriber): () => void;
}

export function createEventHub(): EventHub {
  const subscribers = new Set<EventSubscriber>();
  return {
    publish(event) {
      for (const subscriber of subscribers) {
        if (subscriber.canSee(event.docId)) subscriber.send(event);
      }
    },
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
  };
}
