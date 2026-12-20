import type { ShortcutMatchMode, WorkbenchShortcutPreferences } from "@/api/auth";

export function shortcutMode(prefs?: WorkbenchShortcutPreferences): ShortcutMatchMode {
  return prefs?.schemaVersion === 1 && prefs.matchMode === "physical" ? "physical" : "character";
}

// Use the US legends as stable v1 binding tokens. Never try the logical character
// as a second candidate, even when the browser omits code.
const printableCodes = new Map([
  ["Minus", "-_"],
  ["Equal", "=+"],
  ["BracketLeft", "[{"],
  ["BracketRight", "]}"],
  ["Backslash", "\\|"],
  ["Semicolon", ";:"],
  ["Quote", "'\""],
  ["Backquote", "`~"],
  ["Comma", ",<"],
  ["Period", ".>"],
  ["Slash", "/?"],
  ["Space", "  "],
]);
for (let i = 0; i < 10; i++) printableCodes.set("Digit" + i, String(i) + ")!@#$%^&*("[i]);

export function physicalKey(code: string, shift: boolean): string | undefined {
  if (/^Key[A-Z]$/.test(code)) return code[3].toLowerCase();
  if (
    /^(?:Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown|Backspace|Delete|Insert|Tab|Enter|Escape|F(?:[1-9]|1[0-2]))$/.test(
      code,
    )
  )
    return code.toLowerCase();
  return printableCodes.get(code)?.[shift ? 1 : 0];
}

export function shortcutKey(e: KeyboardEvent, mode: ShortcutMatchMode) {
  if (mode === "physical") return physicalKey(e.code, e.shiftKey);
  return e.key?.toLowerCase();
}

export function isShortcutTextInput(e: KeyboardEvent) {
  return (
    e.isComposing ||
    e.keyCode === 229 ||
    e.key === "Dead" ||
    e.key === "Process" ||
    e.key === "Unidentified" ||
    e.getModifierState?.("AltGraph") ||
    (e.altKey && (e.ctrlKey || e.metaKey) && e.key?.length === 1)
  );
}

const printableKeys = [false, true].map(
  (shift) => new Set(Array.from(printableCodes.keys(), (code) => physicalKey(code, shift))),
);

export function hasPhysicalKey(binding: { key: string; modifiers: string[] }) {
  return (
    binding.key.length > 1 ||
    /^[a-z]$/.test(binding.key) ||
    printableKeys[binding.modifiers.includes("shift") ? 1 : 0].has(binding.key)
  );
}
