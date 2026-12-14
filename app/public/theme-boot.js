// Runs before the first paint (a blocking script in the head), so a saved
// appearance is already on the page when it is first drawn. The same choices
// are read again, and validated the same way, by app/src/appearance.ts.
;(function () {
  try {
    var themes = ['light', 'dark', 'contrast-light', 'contrast-dark']
    var theme = localStorage.getItem('kithmoot.appearance')
    if (themes.indexOf(theme) >= 0) document.documentElement.setAttribute('data-theme', theme)
    if (localStorage.getItem('kithmoot.palette') === 'blue-yellow') document.documentElement.setAttribute('data-palette', 'blue-yellow')
  } catch (e) { /* storage refused: the app follows the device */ }
})()
