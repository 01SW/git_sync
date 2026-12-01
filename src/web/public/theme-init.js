/* 首屏前决定浅色 / 深色，避免深色用户先看到白屏。
   独立文件而非内联脚本：生产环境 CSP 为 script-src 'self'，内联脚本会被拦截。 */
(function () {
  try {
    var stored = window.localStorage.getItem('git-sync-theme');
    var dark =
      stored === 'dark' ||
      (stored !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch (error) {
    document.documentElement.dataset.theme = 'light';
  }
})();
