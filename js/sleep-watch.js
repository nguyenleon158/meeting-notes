/* ============================================
   MeetNote AI — Sleep watch
   Notices that the computer slept (lid closed) while a meeting
   was recording. Nothing runs during sleep, so it is caught on
   wake: a short heartbeat finds the wall clock jumped far past
   its interval.
   ============================================ */

const SleepWatch = {
  // A hidden tab's timers can be delayed by about a minute; a jump well
  // beyond that only happens when the computer itself was suspended.
  GAP_MS: 3 * 60 * 1000,
  INTERVAL_MS: 2000,

  _timer: null,
  _lastBeat: 0,

  /**
   * Watch for a sleep. `onWake({ sleptAt, wokeAt })` runs once, on the first
   * heartbeat after waking; `sleptAt` is the last moment the page was awake.
   */
  start(onWake) {
    this.stop();
    this._lastBeat = Date.now();
    this._timer = setInterval(() => {
      const now = Date.now();
      const sleptAt = this._lastBeat;
      this._lastBeat = now;
      if (now - sleptAt >= this.GAP_MS) {
        this.stop();
        onWake({ sleptAt, wokeAt: now });
      }
    }, this.INTERVAL_MS);
  },

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
};
