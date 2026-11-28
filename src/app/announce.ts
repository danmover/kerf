// What a screen reader says without being asked: one polite live region for the whole app. Builds and checks
// finishing, the selection changing and Claude finishing a reply are said here (ui/Announcer.tsx wires them up);
// anything already said by a toast is not said again.

let region: HTMLElement | null = null;
let last = "";
let timer: number | undefined;

function ensure(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (region?.isConnected) return region;
  region = document.createElement("div");
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  region.setAttribute("role", "status");
  region.className = "sr-only";
  region.id = "kerf-announcer";
  document.body.appendChild(region);
  return region;
}

/** Say something to a screen reader, once. Saying the same again straight after is left out. */
export function announce(text: string) {
  const r = ensure();
  if (!r || !text || text === last) return;
  last = text;
  // empty first, so the same words a while later are said again
  r.textContent = "";
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    r.textContent = text;
    // after a while the same words may be said again
    window.setTimeout(() => {
      if (last === text) last = "";
    }, 4000);
  }, 60);
}

/** What the checks came to, in words: "All 33 checks pass", "2 checks fail, 31 pass". */
export function checksWords(pass: number, fail: number, warn: number): string {
  if (!pass && !fail) return "No checks ran";
  const warns = warn ? `, ${warn} ${warn === 1 ? "warning" : "warnings"}` : "";
  if (!fail) return `All ${pass} checks pass${warns}`;
  return `${fail} ${fail === 1 ? "check fails" : "checks fail"}, ${pass} pass${warns}`;
}

/** The selection, in words: "Selected lid", "3 parts selected", "Nothing selected". */
export function selectionWords(labels: string[]): string {
  if (!labels.length) return "Nothing selected";
  if (labels.length === 1) return `Selected ${labels[0]}`;
  if (labels.length <= 3) return `Selected ${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `${labels.length} parts selected`;
}

/** Claude's reply, in a few words: its first sentence, without the markdown, cut at a word near 140 characters. */
export function replyWords(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_#>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "Claude replied";
  const first = /^.+?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain;
  const cut = first.length > 140 ? `${first.slice(0, 140).replace(/\s+\S*$/, "")}…` : first;
  return `Claude replied: ${cut}`;
}
