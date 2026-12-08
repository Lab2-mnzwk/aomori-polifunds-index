(function () {
  const THEME_KEY = "aomori-polifunds-theme";
  const VALID_THEMES = ["light", "dark", "system"];
  const FONT_KEY = "aomori-polifunds-font-size";
  const VALID_FONTS = ["normal", "large", "xlarge"];

  function readStored(key, valid, fallback) {
    try {
      const value = localStorage.getItem(key);
      if (valid.includes(value)) return value;
    } catch (_) {
      // Ignore storage errors
    }
    return fallback;
  }

  function writeStored(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {
      // Ignore storage errors
    }
  }

  function applyTheme(choice) {
    const next = VALID_THEMES.includes(choice) ? choice : "system";
    document.documentElement.setAttribute("data-theme", next);
    document.querySelectorAll(".theme-switch button[data-theme-choice]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-theme-choice") === next));
    });
  }

  function applyFontSize(choice) {
    const next = VALID_FONTS.includes(choice) ? choice : "normal";
    document.documentElement.setAttribute("data-font-size", next);
    document.querySelectorAll(".font-switch button[data-font-choice]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-font-choice") === next));
    });
  }

  function initControls() {
    applyTheme(readStored(THEME_KEY, VALID_THEMES, "system"));
    applyFontSize(readStored(FONT_KEY, VALID_FONTS, "normal"));

    document.querySelectorAll(".theme-switch button[data-theme-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const choice = btn.getAttribute("data-theme-choice");
        if (!VALID_THEMES.includes(choice)) return;
        writeStored(THEME_KEY, choice);
        applyTheme(choice);
      });
    });

    document.querySelectorAll(".font-switch button[data-font-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const choice = btn.getAttribute("data-font-choice");
        if (!VALID_FONTS.includes(choice)) return;
        writeStored(FONT_KEY, choice);
        applyFontSize(choice);
      });
    });

    window.addEventListener("storage", (event) => {
      if (event.key === THEME_KEY) applyTheme(readStored(THEME_KEY, VALID_THEMES, "system"));
      if (event.key === FONT_KEY) applyFontSize(readStored(FONT_KEY, VALID_FONTS, "normal"));
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initControls);
  } else {
    initControls();
  }
})();
