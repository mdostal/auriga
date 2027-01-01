// Site motion, from the dostal-tools motion kit: the theme spreads from the theme button, and the four
// board counts in the dashboard preview roll up once when they scroll into view. Every effect has a still
// end state and none runs under prefers-reduced-motion or <html data-motion="reduce">. Without this script
// the pages show the same end state.
import { themeWipe, odometer, whenVisible, reducedMotion } from './motion-kit.js';

// theme.js owns the theme button; it calls this to make the change.
window.aurigaThemeWipe = (apply, event) => themeWipe(apply, { from: event });

if (!reducedMotion()) {
  document.querySelectorAll('[data-roll-from]').forEach((el) => {
    const to = el.textContent.trim();
    const from = el.getAttribute('data-roll-from');
    // Show the start value, roll to the real one once on screen. Screen readers get the real value from the start.
    odometer(el, from, { from });
    el.querySelector('.mk-sr').textContent = to;
    whenVisible(el, () => odometer(el, to), { threshold: 0.6 });
  });
}
