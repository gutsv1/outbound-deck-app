// Human pacing for the demo walkthrough (aidraft-demo.walkthrough.mjs).
//
// A Playwright video shows no mouse pointer and every action lands in the
// same frame, which nobody can follow. So: a drawn pointer that follows the
// real mouse events, a glide to each target before the click, typing with a
// per-key delay, and pauses that all scale with one `speed` factor
// (--speed=0.5 for a quick check, 1 for the recording).

const CURSOR = `(() => {
  if (window.__demoCursor) return;
  const make = () => {
    const c = document.createElement("div");
    c.id = "demo-cursor";
    c.style.cssText = "position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;" +
      "background:rgba(255,196,0,.55);border:2px solid rgba(60,40,0,.75);z-index:2147483647;pointer-events:none;transition:transform .08s";
    document.documentElement.appendChild(c);
    window.__demoCursor = c;
    addEventListener("mousemove", (e) => { c.style.left = e.clientX + "px"; c.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { c.style.transform = "scale(.6)"; }, true);
    addEventListener("mouseup", () => { c.style.transform = "scale(1)"; }, true);
  };
  if (document.documentElement) make(); else addEventListener("DOMContentLoaded", make);
})();`;

export function pacer(page, speed = 1) {
  const pause = (ms) => page.waitForTimeout(Math.max(50, ms * speed));
  let at = { x: 720, y: 450 };

  /** Glide the pointer to the middle of `locator`. */
  async function hover(locator) {
    await locator.scrollIntoViewIfNeeded();
    const b = await locator.boundingBox();
    if (!b) throw new Error("demo: target has no box");
    at = { x: b.x + b.width / 2, y: b.y + Math.min(b.height / 2, 40) };
    await page.mouse.move(at.x, at.y, { steps: Math.max(4, Math.round(24 * speed)) });
    await pause(350);
  }
  async function click(locator) {
    await hover(locator);
    await page.mouse.down();
    await page.mouse.up();
    await pause(500);
  }
  /** Click into a field and type like a person. */
  async function type(locator, text) {
    await click(locator);
    await locator.pressSequentially(text, { delay: Math.max(1, Math.round(28 * speed)) });
    await pause(400);
  }
  async function choose(locator, value) {
    await hover(locator);
    await locator.selectOption(value);
    await pause(600);
  }
  return { pause, hover, click, type, choose };
}

export const installCursor = (context) => context.addInitScript(CURSOR);
