// Runs before first paint (a plain script, not a module): light or dark mode, so pages don't flash.
// The theme itself (data-look) is already set by the server in the HTML.
(function () {
  var t = 'system';
  try { t = localStorage.getItem('wp.theme') || 'system'; } catch (e) {}
  if (t === 'system') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
})();
