// A pretend sensor box for testing the real hub and sculpture without the
// sensors: the demo's room (room.js), sending readings as the sensor board
// would, on a clock that can run fast. The hub's own readings are ignored
// meanwhile, and the readings go to a separate show ("test").

import { Room } from "./room.js";
import { CHANNELS, CORE_CHANNELS, formatReading } from "./protocol.js";

export const TEST_SHOW = "test";

export class SimSensor {
  // onLine(text): a reading line, as the hub prints it.
  constructor({ onLine, speed = 720, startUnix = null, interval = 300, seed = 1 } = {}) {
    this.onLine = onLine || (() => {});
    this.speed = Math.max(1, speed);
    this.interval = interval;
    this.room = new Room({ seed });
    this.clock = startUnix ?? Math.floor(Date.now() / 1000);
    this.next = this.clock;
    this.seq = 0;
    this.timer = null;
  }

  get now() { return this.clock; }
  setSpeed(s) { this.speed = Math.max(1, s); }

  start() {
    if (this.timer) return;
    this.last = performance.now();
    this.timer = setInterval(() => this._tick(), 100);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  // Jump the clock forward, producing every reading on the way.
  skip(seconds) { this._until(this.clock + seconds); }

  _tick() {
    const t = performance.now();
    const dReal = (t - this.last) / 1000;
    this.last = t;
    this._until(this.clock + dReal * this.speed);
  }

  _until(end) {
    while (this.next <= end) {
      this.clock = this.next;
      this._reading();
    }
    this.clock = end;
  }

  _reading() {
    const v = this.room.read(this.next);
    const r = { unix: this.next, seq: this.seq++, sim: CORE_CHANNELS.slice(), old: false };
    for (const c of CHANNELS) r[c] = CORE_CHANNELS.includes(c) ? v[c] : null;
    this.onLine(formatReading(r));
    this.next += this.interval;
  }
}
