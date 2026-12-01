// The composer's one keyboard rule, kept out of the component so it can be tested without a browser.
//
// Ctrl/Command+Enter sends, a plain Enter is the owner's own newline, and an Enter that commits an IME candidate is
// neither. Shift does not change the shortcut (the legacy composer ignored it too), and `keyCode 229` is checked because
// Safari ends a composition with a keydown that already reports `isComposing: false`.

export type ComposerKeyEvent = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
};

export function isSendShortcut(event: ComposerKeyEvent): boolean {
  if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return false;
  return !event.isComposing && event.keyCode !== 229;
}
