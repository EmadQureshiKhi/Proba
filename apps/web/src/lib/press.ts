/**
 * Leaving a field shows what is wrong with it, which moves everything below. When the field was left by pressing a button
 * there, the button must not move away before the press ends, or the click is lost.
 */
let pressed = false;
let waiting: Array<() => void> = [];

function released() {
  pressed = false;
  // After the click event, which follows the release.
  setTimeout(() => {
    const run = waiting;
    waiting = [];
    for (const fn of run) fn();
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("mousedown", () => (pressed = true), true);
  // A drag ends without a mouseup, and a press can end in another window.
  for (const end of ["mouseup", "dragend", "blur"]) window.addEventListener(end, (e) => (end !== "blur" || e.target === window) && released(), true);
}

/** Run now, or as soon as the press that is going on has done its work. */
export function afterPress(fn: () => void): void {
  if (pressed) waiting.push(fn);
  else fn();
}
