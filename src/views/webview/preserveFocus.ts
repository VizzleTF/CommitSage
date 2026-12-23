// Run a DOM-replacing rebuild while preserving what the user was doing.
//
// Every setSetting round-trips through the host and echoes back as a fresh state
// push, which rebuilds the whole tree. Without this, an echo (or any async push
// like a finished model refresh) would steal focus, reset the caret, drop the
// text being typed, and jump the scroll mid-edit. Controls carry stable ids, so
// re-querying by id reattaches focus, draft text and selection to the rebuilt
// node.
//
// Kept separate from main.ts so it's a single-responsibility, unit-testable
// unit (no ViewState or vscode-api dependency).
export function preserveFocus(rebuild: () => void): void {
    const active = document.activeElement;
    const activeId = active?.id || null;
    // Text fields save on `change` (blur), so an unsaved edit lives only in the
    // DOM. An untouched field takes the pushed value (it may have changed elsewhere).
    const draft = isTextField(active) && active.value !== active.defaultValue ? active.value : null;
    const selStart = isTextField(active) ? active.selectionStart : null;
    const selEnd = isTextField(active) ? active.selectionEnd : null;
    const scrollY = window.scrollY;

    rebuild();

    const next = activeId ? document.getElementById(activeId) : null;
    next?.focus();
    if (isTextField(next)) {
        restoreDraft(next, draft);
        restoreSelection(next, selStart, selEnd);
    }
    window.scrollTo({ top: scrollY });
}

function restoreDraft(field: HTMLInputElement | HTMLTextAreaElement, draft: string | null): void {
    if (draft === null || field.disabled) {
        return;
    }
    field.value = draft;
    // The combobox empties itself on focus; re-run its filter on the restored text.
    if (field.getAttribute('role') === 'combobox') {
        field.dispatchEvent(new Event('input'));
    }
}

function restoreSelection(field: HTMLInputElement | HTMLTextAreaElement, start: number | null, end: number | null): void {
    if (start === null) {
        return;
    }
    try {
        field.setSelectionRange(start, end ?? start);
    } catch {
        // Non-text inputs (number) reject setSelectionRange — ignore.
    }
}

function isTextField(node: Element | null): node is HTMLInputElement | HTMLTextAreaElement {
    return node instanceof HTMLTextAreaElement
        || (node instanceof HTMLInputElement && node.type !== 'checkbox');
}
