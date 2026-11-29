/**
 * Copy text to the OS clipboard from any Natively renderer.
 *
 * `navigator.clipboard.writeText` requires the calling document to be FOCUSED;
 * Chromium rejects with NotAllowedError otherwise. The overlay is shown
 * inactive (showInactive) so the meeting app keeps the foreground, and on
 * Windows a copy button pressed while it is not the active window failed
 * silently.
 *
 * The main process has no focus requirement, so route through it first and keep
 * `navigator.clipboard` as the fallback: for contexts without the bridge and for
 * a bridge call that fails or rejects.
 *
 * Rejects when the copy did not happen, like the `navigator.clipboard.writeText`
 * calls it replaced, so callers keep their success/failure handling.
 *
 * Ported from upstream b100c2e2.
 */
export async function copyText(text: string): Promise<void> {
    const value = typeof text === 'string' ? text : String(text ?? '');
    const bridge = (window as any).electronAPI?.clipboardWriteText as
        | ((t: string) => Promise<{ success: boolean }>)
        | undefined;
    if (bridge) {
        try {
            const res = await bridge(value);
            if (res?.success) return;
        } catch {
            // Fall through to the renderer path.
        }
    }
    await navigator.clipboard.writeText(value);
}
