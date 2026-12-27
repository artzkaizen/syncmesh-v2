import type { Pace } from "./pace.js";

/** One socket's frames on their way in. */
export interface Intake {
  /** Hands over one frame: acted on now while there is time, and otherwise when its turn comes. */
  readonly receive: (frame: Uint8Array) => void;
  /** The socket is gone: `gone` runs once every frame it sent before that was acted on. */
  readonly closed: (gone: () => void) => void;
}

interface Waiting {
  readonly frames: Uint8Array[];
  bytes: number;
  after: (() => void) | undefined;
}

export interface IntakeHandlers {
  readonly receive: (frame: Uint8Array) => void;
  /** The socket holds more here than one may. What it sent until then is acted on first. */
  readonly overflowed: () => void;
}

/**
 * Takes frames in from every socket of a host without keeping its event loop: a frame is acted on
 * as it arrives while this turn has time, and past that the sockets wait and are taken one frame
 * each in turn, so one that brings a thousand does not hold up one that brings one. Each socket's
 * own frames stay in the order it sent them.
 *
 * @param maxBytes What one socket may have waiting here.
 */
export function createIntakes(pace: Pace, maxBytes: number) {
  const queues = new Map<Waiting, IntakeHandlers>();
  let working = false;

  /** Takes the next frame of the socket at the head of the line, and puts the socket at its end. */
  const step = (): void => {
    const [head] = queues;
    if (head === undefined) return;
    const [queue, handlers] = head;
    queues.delete(queue);
    const frame = queue.frames.shift();
    if (frame !== undefined) {
      queue.bytes -= frame.byteLength;
      handlers.receive(frame);
    }
    if (queue.frames.length > 0) queues.set(queue, handlers);
    else queue.after?.();
  };
  const work = async (): Promise<void> => {
    working = true;
    while (queues.size > 0) {
      while (!pace.left()) await pace.next();
      step();
      // what the frame set going runs before the next is taken, and is counted in the same turn
      await undefined;
    }
    working = false;
  };

  return (handlers: IntakeHandlers): Intake => {
    const queue: Waiting = { frames: [], bytes: 0, after: undefined };
    let over = false;
    return {
      receive: (frame) => {
        if (over) return;
        if (!queues.has(queue) && !working && pace.left()) return handlers.receive(frame);
        // copied: the runtime may use a frame's memory again once this returns
        queue.frames.push(frame.slice());
        queue.bytes += frame.byteLength;
        queues.set(queue, handlers);
        if (queue.bytes > maxBytes) {
          over = true;
          queue.after = handlers.overflowed;
        }
        if (!working) void work();
      },
      closed: (gone) => {
        over = true;
        if (queues.has(queue)) queue.after = gone;
        else gone();
      },
    };
  };
}
