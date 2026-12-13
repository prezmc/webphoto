// Scrolling is the one thing that must never stutter. While the page (or any panel) is
// scrolling, the frosted-glass top bars drop their backdrop blur, which the browser would
// otherwise recompute over the moving photos on every frame, and show a near-opaque
// background in the same colour instead. It comes back 200 ms after scrolling stops.
// Only the bars change class, so the rest of the page isn't restyled.
const SETTLE_MS = 200;
let until = 0, timer = null, bars = [];

/** True while a scroll is in progress (or just ended). */
export const isScrolling = () => performance.now() < until;

document.addEventListener('scroll', () => {
  const was = isScrolling();
  until = performance.now() + SETTLE_MS;
  if (!was) {
    bars = [...document.querySelectorAll('.topbar, .public-top')];
    for (const b of bars) b.classList.add('scrolling');
  }
  clearTimeout(timer);
  timer = setTimeout(() => { for (const b of bars) b.classList.remove('scrolling'); bars = []; }, SETTLE_MS);
}, { capture: true, passive: true });
