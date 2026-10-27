(function () {
  var stored = localStorage.getItem('crm_theme');
  var isLight = stored === 'light';
  document.documentElement.classList.toggle('dark', !isLight);
  document.documentElement.classList.toggle('light', isLight);
  document.documentElement.style.colorScheme = isLight ? 'light' : 'dark';
})();
