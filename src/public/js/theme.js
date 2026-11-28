(function () {
  var saved = null;
  try {
    saved = localStorage.getItem("orbit_theme");
  } catch {}
  var theme =
    saved === "light" || saved === "dark"
      ? saved
      : window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  document.documentElement.dataset.theme = theme;
  var meta = document.getElementById("meta-theme-color");
  if (meta) meta.setAttribute("content", theme === "light" ? "#F7F6F3" : "#111113");
})();
