// Every repaint makes macOS recomposite the whole window, so fast effects must not paint each light frame.
// Paints at once when idle, then at most once per interval, always ending on the newest state.
export function createPaintLimit(paint, intervalMs, { now = () => performance.now(), wait = setTimeout } = {}) {
  let waiting = false;
  let last = -Infinity;
  const run = () => { last = now(); paint(); };
  return () => {
    if (waiting) return;
    const remaining = last + intervalMs - now();
    if (remaining <= 0) { run(); return; }
    waiting = true;
    wait(() => { waiting = false; run(); }, remaining);
  };
}
