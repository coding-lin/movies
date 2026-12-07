import { icons } from "./icons";
import { applyTheme, getTheme, THEMES } from "./theme";

export interface ThemePicker {
  /** Goes into the page header. */
  button: HTMLButtonElement;
  /** Must be mounted outside the header, right below it. */
  panel: HTMLDivElement;
}

/**
 * One picker per view: the button lives in that view's header and the panel has
 * to sit outside it, so each view builds its own pair. All of them write to the
 * same <html data-theme>, so switching anywhere affects every page.
 */
export function createThemePicker(
  signal: AbortSignal,
  compact = false
): ThemePicker {
  const button = document.createElement("button");
  button.type = "button";
  button.className = compact ? "local-icon-btn local-theme-icon-btn" : "local-text-btn";
  button.innerHTML = compact
    ? icons.palette("local-icon-svg")
    : `${icons.palette("local-icon-svg")}<span>主题</span>`;
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-label", "切换界面配色");
  button.title = "切换界面配色";

  const panel = document.createElement("div");
  panel.className = "local-theme-panel";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", "界面配色");
  panel.hidden = true;

  const buttons = new Map<string, HTMLButtonElement>();

  function syncSelection() {
    const active = getTheme();
    for (const [id, option] of buttons) {
      option.classList.toggle("is-active", id === active);
      option.setAttribute("aria-pressed", String(id === active));
    }
  }

  for (const theme of THEMES) {
    const option = document.createElement("button");
    option.type = "button";
    option.className = "local-theme-option";
    const dot = document.createElement("span");
    dot.className = "local-theme-dot";
    dot.style.background = theme.dot;
    const label = document.createElement("span");
    label.textContent = theme.label;
    option.append(dot, label);
    option.addEventListener(
      "click",
      () => {
        applyTheme(theme.id);
        syncSelection();
      },
      { signal }
    );
    buttons.set(theme.id, option);
    panel.appendChild(option);
  }
  syncSelection();

  let open = false;
  button.addEventListener(
    "click",
    () => {
      open = !open;
      panel.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      if (open) syncSelection();
    },
    { signal }
  );

  return { button, panel };
}
