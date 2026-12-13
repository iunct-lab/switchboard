/**
 * While a phone's on-screen keyboard is up, the page keeps its height and only the visible area shrinks (iOS). The app then
 * takes the visible height instead, and hides the bars below the screen's top and bottom so the composer and its send button
 * stay in view. Both go back when the keyboard closes. Written to <html> (a data attribute and a CSS variable), not to React state,
 * so no screen re-renders for it.
 */

/** The keyboard is taken to be open when the window is taller than the visible area by more than this (a keyboard is over 200px; the browser's toolbar moves less than 100px). */
const KEYBOARD_GAP_PX = 100;

/**
 * Follows the visible area of the page. Returns a function that stops following. Without visualViewport (an old browser) it does nothing.
 * When the keyboard is about to open and the focused field's group (data-keyboard-area) is already inside the visible area, nothing is set, so the layout a
 * phone shows today stays as it is.
 */
export function watchKeyboard(win: Pick<Window, "innerHeight" | "visualViewport">, root: HTMLElement): () => void {
  const vv = win.visualViewport;
  if (!vv) return () => undefined;
  const update = () => {
    // Pinch zoom shrinks visualViewport.height too: scale brings it back to the layout's size, so a zoom is not taken for a keyboard.
    const h = vv.height * vv.scale;
    if (win.innerHeight - h > KEYBOARD_GAP_PX) {
      // Entering the keyboard state: an input whose group (the field with its send/start button or key row) is already
      // visible keeps the layout it has (a later resize does not check this).
      const entering = root.dataset.keyboard === undefined;
      const end = entering ? groupEnd(root.ownerDocument.activeElement) : null;
      if (end && end.getBoundingClientRect().bottom <= vv.offsetTop + vv.height) return;
      root.dataset.keyboard = "";
      root.style.setProperty("--app-height", `${h}px`);
      // The field was scrolled into view at the full height; the app is now shorter, so its buttons under it would sit
      // below the shortened scroller. Bring the group's end back into view.
      end?.scrollIntoView({ block: "end" });
    } else {
      delete root.dataset.keyboard;
      root.style.removeProperty("--app-height");
    }
  };
  update();
  vv.addEventListener("resize", update);
  // The keyboard can open from a field already in view (nothing set) and stay up while the focus moves to the composer:
  // no resize comes then, so a focus change is checked too.
  const doc = root.ownerDocument;
  doc.addEventListener("focusin", update);
  return () => {
    vv.removeEventListener("resize", update);
    doc.removeEventListener("focusin", update);
  };
}

/**
 * The element whose bottom must be visible for the focused field to be usable: the field's group (data-keyboard-area), or,
 * when the group is taller than the screen (Home's whole form), the element inside it marked data-keyboard-end (the row
 * with 今すぐ始める). A field below that row (Home's 詳細) is its own end: the start row is not what it is typed for.
 * Without a group, the field itself.
 */
function groupEnd(focused: Element | null): Element | null {
  if (!focused) return null;
  const area = focused.closest("[data-keyboard-area]");
  if (!area) return focused;
  const end = area.querySelector("[data-keyboard-end]");
  if (!end) return area;
  return focused.getBoundingClientRect().bottom <= end.getBoundingClientRect().bottom ? end : focused;
}
