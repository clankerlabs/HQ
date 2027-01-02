// apps/client/e2e/phone-audit.ts -- what a phone cannot forgive, measured on the screen that is open: a page
// that slides sideways, a control smaller than a fingertip, a field that makes iOS zoom in, text too
// small to read, and a control under the notch or the home bar. The screens script and mobile.e2e.ts run it.
import assert from "node:assert/strict";
import type { Page } from "playwright";

/** Apple's smallest target, in CSS pixels, and the field size under which iOS Safari zooms the page. */
const TARGET = 44;
const FIELD = 16;
const TEXT = 11;

/** One line for each thing that is wrong, or none. `insets` are the notch and the home bar, when the page has them. */
export function auditPhone(
  page: Page,
  insets: { top: number; bottom: number } = { top: 0, bottom: 0 },
): Promise<string[]> {
  return page.evaluate(
    ({ target, field, text, insets }) => {
      const out = new Set<string>();
      const W = innerWidth;
      const H = innerHeight;
      const name = (el: Element) => {
        const own =
          el.getAttribute("data-testid") ||
          el.getAttribute("aria-label") ||
          (el.textContent || "").trim().slice(0, 30);
        const near = el.getAttribute("data-testid")
          ? ""
          : el.parentElement
              ?.closest("[data-testid]")
              ?.getAttribute("data-testid");
        return `${el.tagName.toLowerCase()} "${own}"${near ? ` in ${near}` : ""}`;
      };
      const seen = (el: Element) => {
        const r = el.getBoundingClientRect();
        if (
          r.width < 2 ||
          r.height < 2 ||
          r.bottom <= 0 ||
          r.top >= H ||
          r.right <= 0 ||
          r.left >= W
        )
          return null;
        const s = getComputedStyle(el);
        if (s.visibility !== "visible" || Number(s.opacity) === 0) return null;
        // What is behind an open sheet, or scrolled under a bar, is not on offer.
        const x = Math.min(W - 1, Math.max(0, r.left + r.width / 2));
        const y = Math.min(H - 1, Math.max(0, r.top + r.height / 2));
        const top = document.elementFromPoint(x, y);
        return top &&
          (el.contains(top) ||
            top.contains(el) ||
            top.closest("label")?.contains(el))
          ? r
          : null;
      };
      if (document.documentElement.scrollWidth > W)
        out.add(
          `sideways: the page is ${document.documentElement.scrollWidth} wide on ${W}`,
        );
      for (const el of document.querySelectorAll("main *, body *")) {
        const s = getComputedStyle(el);
        // A box that scrolls up and down must not slide sideways with it; code and tabs scroll on purpose (overflow-x only).
        if (
          /(auto|scroll)/.test(s.overflowY) &&
          el.scrollWidth > el.clientWidth + 1 &&
          el.clientWidth > 0 &&
          s.overflowX !== "hidden" &&
          el.scrollHeight > el.clientHeight + 1 &&
          seen(el)
        )
          out.add(
            `sideways: ${name(el)} is ${el.scrollWidth} wide in ${el.clientWidth}`,
          );
      }
      for (const el of document.querySelectorAll(
        'button, a[href], summary, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="menuitem"], [role="option"], input, select, textarea',
      )) {
        const r = seen(el);
        if (!r) continue;
        const input = el.matches(
          'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), select, textarea',
        );
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (input && px < field) out.add(`zooms: ${name(el)} is ${px}px`);
        // A line of a diff takes the tap over its whole width, and is 32 high so that a screen still shows some code.
        if (el.matches('[data-testid^="line-"]')) {
          const row = el
            .closest('[data-testid="diff-line"]')
            ?.getBoundingClientRect();
          if (!row || row.height < 32)
            out.add(
              `small: the line of ${name(el)} is ${Math.round(row?.height ?? 0)} high`,
            );
          continue;
        }
        // A link in a sentence is read, not aimed at.
        if (el.matches("a[href]") && getComputedStyle(el).display === "inline")
          continue;
        // The area that takes the tap, wherever it is drawn (a label, a ::after): probe a fingertip around the middle.
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const label =
          el.closest("label") ||
          (el.id
            ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
            : null);
        const takes = (x: number, y: number) => {
          if (x < 0 || y < 0 || x >= W || y >= H) return true;
          const hit = document.elementFromPoint(x, y);
          return Boolean(hit && (el.contains(hit) || label?.contains(hit)));
        };
        const half = target / 2 - 1;
        // A box inside its label: the label is what is tapped.
        const area = label?.contains(el) ? label.getBoundingClientRect() : r;
        const wide =
          area.width >= target - 0.5 ||
          (takes(cx - half, cy) && takes(cx + half, cy));
        const tall =
          area.height >= target - 0.5 ||
          (takes(cx, cy - half) && takes(cx, cy + half));
        if (!wide || !tall)
          out.add(
            `small: ${name(el)} is ${Math.round(r.width)}x${Math.round(r.height)}`,
          );
        if (r.left < -1 || r.right > W + 1) {
          let box = el.parentElement;
          while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowX))
            box = box.parentElement;
          if (!box)
            out.add(
              `cut off: ${name(el)} ends at ${Math.round(r.right)} of ${W}`,
            );
        }
        if (insets.top && cy < insets.top)
          out.add(`under the notch: ${name(el)}`);
        if (insets.bottom && cy > H - insets.bottom)
          out.add(`under the home bar: ${name(el)}`);
      }
      const walk = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      while (walk.nextNode()) {
        const el = walk.currentNode.parentElement;
        if (!el || !walk.currentNode.textContent?.trim() || !seen(el)) continue;
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (px < text) out.add(`tiny: ${name(el)} is ${px}px`);
      }
      return [...out];
    },
    { target: TARGET, field: FIELD, text: TEXT, insets },
  );
}

/** One step of a test on a phone: a picture of it in SHOT_DIR, when that is set, and nothing on it too small to tap or cut off. */
export async function shotOnPhone(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(400);
  if (process.env.SHOT_DIR)
    await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` });
  assert.deepEqual(await auditPhone(page), [], name);
}
