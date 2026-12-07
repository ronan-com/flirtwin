// Owner switches that are not part of a creator's settings: test mode and the emergency stop.
// They are read from the database or the data folder every time, so a change applies at once.
import { existsSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { kvGet, kvSet } from './db.js';

export class ControlError extends Error {
  constructor(message) { super(message); this.name = 'ControlError'; this.status = 400; }
}

export const TEST_DEFAULTS = Object.freeze({ on: true, fans: [], price_cap: 5, takeover_minutes: 60 });
export const STOP_FILE = 'STOP';

export function createControl(db, { dataDir, forceStop = false }) {
  const stopFile = path.join(dataDir, STOP_FILE);

  const testMode = () => ({ ...TEST_DEFAULTS, ...kvGet(db, 'test_mode', {}) });

  function setTestMode(change) {
    const next = testMode();
    const { on, fans, price_cap, takeover_minutes, confirm, ...rest } = change ?? {};
    if (Object.keys(rest).length) throw new ControlError(`Unknown field "${Object.keys(rest)[0]}".`);
    if (on !== undefined) {
      if (typeof on !== 'boolean') throw new ControlError('on must be true or false.');
      if (on === false && next.on && confirm !== true) throw new ControlError('Turning test mode off lets the bot answer every fan at full price. Send "confirm": true.');
      next.on = on;
    }
    if (fans !== undefined) {
      if (!Array.isArray(fans) || fans.length > 50 || fans.some(f => !Number.isSafeInteger(f) || f <= 0)) throw new ControlError('fans must be a list of up to 50 Telegram user ids.');
      next.fans = [...new Set(fans)];
    }
    if (price_cap !== undefined) {
      if (!Number.isInteger(price_cap) || price_cap < 1 || price_cap > 100) throw new ControlError('price_cap must be a whole number from 1 to 100 Stars.');
      next.price_cap = price_cap;
    }
    if (takeover_minutes !== undefined) {
      if (!Number.isInteger(takeover_minutes) || takeover_minutes < 1 || takeover_minutes > 1440) throw new ControlError('takeover_minutes must be from 1 to 1440.');
      next.takeover_minutes = takeover_minutes;
    }
    kvSet(db, 'test_mode', next);
    return next;
  }

  const stopped = () => forceStop || existsSync(stopFile);

  // Also works by hand: create or delete the STOP file in the data folder.
  function setStop(on) {
    if (typeof on !== 'boolean') throw new ControlError('on must be true or false.');
    if (on) {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(stopFile, 'stopped\n');
    } else {
      if (forceStop) throw new ControlError('V4_STOP is set on the server. Remove it and restart.');
      rmSync(stopFile, { force: true });
    }
    return stopped();
  }

  return {
    testMode, setTestMode, stopped, setStop, stopFile,
    forcedStop: () => forceStop,
    // May the bot talk to this fan at all.
    fanAllowed(fanId) { const t = testMode(); return !t.on || t.fans.includes(fanId); },
    // The price actually asked.
    price(stars) { const t = testMode(); return t.on ? Math.min(stars, t.price_cap) : stars; },
  };
}
