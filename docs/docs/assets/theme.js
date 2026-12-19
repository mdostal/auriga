// Theme button for the Pages site (home and docs). Night is the default; Day follows the OS until a choice is
// saved. The label stays "Day chart" and aria-pressed carries the state, so the control keeps one name.
// motion.js (the dostal-tools motion kit) defines window.aurigaThemeWipe; without it the theme just changes.
(function () {
  var root = document.documentElement;
  function isLight() { var d = root.dataset.theme; return d ? d === 'light' : matchMedia('(prefers-color-scheme: light)').matches; }
  var SUN = '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/></g>';
  var MOON = '<path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" fill="currentColor"/>';
  document.querySelectorAll('[data-theme-btn]').forEach(function (btn) {
    var ic = btn.querySelector('svg');
    function paint() { var l = isLight(); btn.setAttribute('aria-pressed', l); ic.innerHTML = l ? SUN : MOON; }
    btn.addEventListener('click', function (event) {
      var next = isLight() ? 'dark' : 'light';
      var apply = function () { root.dataset.theme = next; };
      if (window.aurigaThemeWipe) window.aurigaThemeWipe(apply, event); else apply();
      try { localStorage.setItem('auriga.theme', next); } catch (e) {}
      paint();
    });
    paint();
  });
})();
