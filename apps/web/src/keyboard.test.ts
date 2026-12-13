import { describe, expect, test } from "bun:test";
import { watchKeyboard } from "./keyboard.ts";

/** A visualViewport with the fields the watcher reads; resize events are dispatched on it like the browser does. */
function viewport(height: number, scale = 1, offsetTop = 0) {
  return Object.assign(new EventTarget(), { height, scale, offsetTop });
}

/** The <html> element as far as watchKeyboard looks at it: dataset, the inline style, and the focused field with its group. */
function root(focused?: { bottom: number; area?: number; end?: number }) {
  const style = new Map<string, string>();
  const scrolled: string[] = [];
  const el = (name: string, bottom: number, more: object = {}) => ({ getBoundingClientRect: () => ({ bottom }), scrollIntoView: () => scrolled.push(name), ...more });
  // the field's group (data-keyboard-area): its button row may sit below the field; a tall group names its end (data-keyboard-end)
  const end = focused?.end === undefined ? null : el("end", focused.end);
  const area = focused?.area === undefined ? null : el("area", focused.area, { querySelector: () => end });
  return {
    scrolled,
    dataset: {} as Record<string, string | undefined>,
    style: {
      setProperty: (k: string, v: string) => style.set(k, v),
      removeProperty: (k: string) => style.delete(k),
      get: (k: string) => style.get(k),
    },
    // an EventTarget: the watcher listens to focusin on the document
    ownerDocument: Object.assign(new EventTarget(), { activeElement: (focused ? el("field", focused.bottom, { closest: () => area }) : null) as unknown }),
  };
}

function fixture(vv: ReturnType<typeof viewport> | null, r = root()) {
  const win = { innerHeight: 844, visualViewport: vv } as unknown as Pick<Window, "innerHeight" | "visualViewport">;
  const el = r as unknown as HTMLElement;
  const attrs = () => ({ keyboard: r.dataset.keyboard, app: r.style.get("--app-height") });
  return { win, el, r, attrs };
}

describe("watchKeyboard", () => {
  test("(a) the keyboard opening sets the attribute and the app height", () => {
    const vv = viewport(844);
    const { win, el, attrs } = fixture(vv);
    const stop = watchKeyboard(win, el);
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    stop();
  });

  test("(b) the keyboard closing removes both", () => {
    const vv = viewport(450);
    const { win, el, attrs } = fixture(vv);
    const stop = watchKeyboard(win, el);
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    vv.height = 844;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    stop();
  });

  test("(c) a pinch zoom (scale 2, visible height 422) is not taken for a keyboard", () => {
    const vv = viewport(422, 2);
    const { win, el, attrs } = fixture(vv);
    const stop = watchKeyboard(win, el);
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    stop();
  });

  test("(d) without visualViewport it does nothing and returns a function", () => {
    const { win, el, attrs } = fixture(null);
    const stop = watchKeyboard(win, el);
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    expect(typeof stop).toBe("function");
    expect(() => stop()).not.toThrow();
  });

  test("(e) after the returned function runs, resize no longer changes anything", () => {
    const vv = viewport(844);
    const { win, el, attrs } = fixture(vv);
    const stop = watchKeyboard(win, el);
    stop();
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
  });

  test("(f) a focused field already inside the visible area keeps the layout when the keyboard opens", () => {
    // visible area is 0..450 (offsetTop 0): a field whose bottom is 400 is inside it
    const vv = viewport(450, 1, 0);
    const { win, el, r, attrs } = fixture(vv, root({ bottom: 400 }));
    const stop = watchKeyboard(win, el);
    // the first measure (at start) is also the keyboard opening: it sets nothing either
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    stop();
    expect(r.dataset.keyboard).toBeUndefined();
  });

  test("(f') a focused field below the visible area still sets the layout when the keyboard opens", () => {
    const vv = viewport(450, 1, 0);
    const { win, el, attrs } = fixture(vv, root({ bottom: 600 }));
    const stop = watchKeyboard(win, el);
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    stop();
  });

  test("(f'') once the keyboard state is set, a resize does not re-check the focused field", () => {
    const vv = viewport(844, 1, 0);
    const { win, el, attrs } = fixture(vv, root({ bottom: 600 }));
    const stop = watchKeyboard(win, el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    stop();
  });
  test("(g) a visible field whose group (its start button) ends below the visible area still sets the layout", () => {
    const vv = viewport(844);
    const { win, el, attrs } = fixture(vv, root({ bottom: 395, area: 522 }));
    watchKeyboard(win, el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
  });
  test("(h) entering the keyboard state scrolls the group's end back into view (the shorter app would leave the buttons below)", () => {
    const vv = viewport(844);
    const r = root({ bottom: 650, area: 710 });
    const { win, el } = fixture(vv, r);
    watchKeyboard(win, el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(r.scrolled).toEqual(["area"]);
    vv.height = 440; // a later resize while the keyboard is up does not scroll again
    vv.dispatchEvent(new Event("resize"));
    expect(r.scrolled).toEqual(["area"]);
  });

  test("(i) a group taller than the screen is measured and scrolled by its data-keyboard-end element", () => {
    const vv = viewport(844);
    const kept = root({ bottom: 300, area: 900, end: 420 });
    const a = fixture(vv, kept);
    watchKeyboard(a.win, a.el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(a.attrs()).toEqual({ keyboard: undefined, app: undefined }); // the end (420) is visible though the group (900) is not
    const vv2 = viewport(844);
    const moved = root({ bottom: 395, area: 900, end: 522 });
    const b = fixture(vv2, moved);
    watchKeyboard(b.win, b.el);
    vv2.height = 450;
    vv2.dispatchEvent(new Event("resize"));
    expect(b.attrs()).toEqual({ keyboard: "", app: "450px" });
    expect(moved.scrolled).toEqual(["end"]);
  });
  test("(j) focus moving to a hidden composer while the keyboard stays up (no resize) sets the layout", () => {
    const vv = viewport(844);
    const r = root({ bottom: 100 }); // the keyboard opens from a field in view (a title box): nothing is set
    const { win, el, attrs } = fixture(vv, r);
    const stop = watchKeyboard(win, el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: undefined, app: undefined });
    r.ownerDocument.activeElement = { getBoundingClientRect: () => ({ bottom: 700 }), closest: () => null, scrollIntoView: () => r.scrolled.push("composer") };
    r.ownerDocument.dispatchEvent(new Event("focusin"));
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    expect(r.scrolled).toEqual(["composer"]);
    stop(); // and stopping removes the focus listener too
    delete r.dataset.keyboard;
    r.ownerDocument.dispatchEvent(new Event("focusin"));
    expect(r.dataset.keyboard).toBeUndefined();
  });
  test("(k) a field below the group's end row (Home's 詳細) is measured and scrolled by itself, not by the start row", () => {
    const vv = viewport(844);
    const r = root({ bottom: 700, area: 900, end: 560 });
    const { win, el, attrs } = fixture(vv, r);
    watchKeyboard(win, el);
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    expect(attrs()).toEqual({ keyboard: "", app: "450px" });
    expect(r.scrolled).toEqual(["field"]);
  });
});
