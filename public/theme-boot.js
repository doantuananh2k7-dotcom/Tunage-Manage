/* Deterministic Zero-FOUC Theme Boot (same-origin static file for strict CSP `script-src 'self'`) */
(function () {
  var STORAGE_KEY = "tanage:theme";
  var DARK_COLOR = "#0A1310";
  var LIGHT_COLOR = "#F3F8F5";
  var pref = "dark";

  try {
    var stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "dark" || stored === "light" || stored === "system") {
      pref = stored;
    }
  } catch (_err) {
    pref = "dark";
  }

  var resolved;
  if (pref === "dark" || pref === "light") {
    resolved = pref;
  } else {
    resolved =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  }

  var root = document.documentElement;
  var isDark = resolved === "dark";
  root.classList.toggle("dark", isDark);
  root.dataset.theme = resolved;
  root.dataset.themePref = pref;
  root.style.colorScheme = resolved;

  var themeColor = isDark ? DARK_COLOR : LIGHT_COLOR;
  var metas = document.querySelectorAll('meta[name="theme-color"]');
  if (metas.length > 0) {
    for (var i = 0; i < metas.length; i += 1) {
      metas[i].setAttribute("content", themeColor);
    }
  } else {
    var meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", themeColor);
    document.head.appendChild(meta);
  }
})();
