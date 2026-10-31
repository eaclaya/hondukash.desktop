/**
 * The dev-only handle a QA run drives this terminal through, as `window.__till`.
 *
 * It holds no behaviour of its own. Every trigger here is the same callback the
 * app's own timer calls, registered by the effect that owns it, so a poked sweep
 * and a scheduled one cannot diverge — a run that drove a separate code path
 * would be testing the harness.
 *
 * What it buys: the three polls that decide when a queued sale becomes
 * observable run on a 3-minute interval, and the retry ladder on top of them
 * spans over an hour. Advancing the clock and poking the sweep turns a day's
 * worth of waiting into a sequence of calls.
 *
 * Installed only under `import.meta.env.DEV`, so the Tauri build has no such
 * surface.
 */
import { advanceClock, clockOffset, nowIso, resetClock } from './clock';

type Trigger = () => unknown;

const triggers = new Map<string, Trigger>();

/**
 * The till's own state setters and checkout handler, handed over by the screen
 * that owns them so a run can ring a sale without driving a pointer.
 *
 * Only primitives cross this boundary. Composing them into a sale stays in the
 * run's own script, because a harness that built carts in here would be app
 * code that only QA executes, and the first thing to rot.
 *
 * Re-registered on every render, so the handle always closes over current
 * state: read it again after setting anything and before calling submit.
 */
let till: Record<string, unknown> | null = null;

export const registerTill = (handle: Record<string, unknown>): (() => void) => {
  till = handle;
  return () => {
    if (till === handle) till = null;
  };
};

/**
 * Register a timer's callback under `name`, returning the unregister to call
 * from the effect's cleanup.
 */
export const registerTrigger = (name: string, fn: Trigger): (() => void) => {
  triggers.set(name, fn);
  return () => {
    if (triggers.get(name) === fn) triggers.delete(name);
  };
};

const fire = async (name: string): Promise<unknown> => {
  const trigger = triggers.get(name);
  if (!trigger) throw new Error(`No '${name}' trigger is registered; the effect that owns it is not mounted.`);
  return trigger();
};

export type QaBridge = {
  advance: (ms: number) => { offsetMs: number; now: string };
  resetClock: () => { offsetMs: number; now: string };
  clock: () => { offsetMs: number; now: string };
  pos: () => Record<string, unknown> | null;
  sweep: () => Promise<unknown>;
  pollRegister: () => Promise<unknown>;
  pollSharedRegister: () => Promise<unknown>;
  triggers: () => string[];
};

declare global {
  interface Window {
    __till?: QaBridge;
  }
}

export const installQaBridge = (): void => {
  if (!import.meta.env.DEV) return;

  const clock = () => ({ offsetMs: clockOffset(), now: nowIso() });

  window.__till = {
    advance: (ms: number) => {
      advanceClock(ms);
      return clock();
    },
    resetClock: () => {
      resetClock();
      return clock();
    },
    clock,
    pos: () => till,
    sweep: () => fire('sweep'),
    pollRegister: () => fire('registerStatus'),
    pollSharedRegister: () => fire('sharedRegister'),
    triggers: () => [...triggers.keys()],
  };
};
