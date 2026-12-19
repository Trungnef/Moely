import { useEffect, useRef, useState } from 'react';
import type { WindowsVisibility } from '../types/electron';
import { acceleratorToKeys } from '../utils/keyboardUtils';
import { isWindows } from '../utils/platformUtils';

function describeVisibility(visibility: WindowsVisibility | null) {
    if (!isWindows) return 'Uses system screen capture protection on Windows and macOS. Some screen-sharing apps can still capture Natively windows.';
    const hidden = visibility && !visibility.keepTrayIcon ? 'taskbar button and tray icon' : 'taskbar button';
    const shortcut = visibility?.available ? ` Press ${acceleratorToKeys(visibility.accelerator).join('+')} to show or hide Natively.` : '';
    return `Hides the ${hidden}.${shortcut} Screen capture protection may not work with every sharing app.`;
}

export function useUndetectable() {
    const [isUndetectable, setIsUndetectable] = useState<boolean | null>(null);
    const [isUpdating, setIsUpdating] = useState(false);
    const [visibility, setVisibility] = useState<WindowsVisibility | null>(null);
    const [error, setError] = useState<string | null>(null);
    const changeVersion = useRef(0);
    const updating = useRef(false);

    useEffect(() => {
        if (!isWindows) return;
        const api = window.electronAPI;
        if (!api?.getWindowsVisibility || !api.onWindowsVisibilityChanged) return;
        let acceptInitial = true;
        const unsubscribe = api.onWindowsVisibilityChanged(state => {
            acceptInitial = false;
            setVisibility(state);
        });
        api.getWindowsVisibility().then(state => {
            if (acceptInitial) setVisibility(state);
        }).catch(() => {
            if (acceptInitial) setError('Could not load tray and shortcut settings.');
        });
        return () => {
            acceptInitial = false;
            unsubscribe();
        };
    }, []);

    const setKeepTrayIcon = async (enabled: boolean) => {
        if (!visibility || updating.current) return;
        updating.current = true;
        setIsUpdating(true);
        setError(null);
        try {
            // The main process broadcasts the saved preference to all windows.
            await window.electronAPI.setKeepTrayIcon(enabled);
        } catch {
            setError('Could not save the tray icon setting. Try again.');
        } finally {
            updating.current = false;
            setIsUpdating(false);
        }
    };

    useEffect(() => {
        const api = window.electronAPI;
        if (!api?.getUndetectable || !api.onUndetectableChanged || !api.setUndetectable) {
            setError('Undetectable mode is unavailable.');
            return;
        }

        let mounted = true;
        const version = changeVersion.current;
        const unsubscribe = api.onUndetectableChanged(state => {
            changeVersion.current += 1;
            setIsUndetectable(state);
            setError(null);
        });

        api.getUndetectable().then(state => {
            if (mounted && changeVersion.current === version) setIsUndetectable(state);
        }).catch(() => {
            if (mounted && changeVersion.current === version) {
                setError('Could not load Undetectable mode.');
            }
        });

        return () => {
            mounted = false;
            unsubscribe();
        };
    }, []);

    const toggleUndetectable = async (): Promise<boolean | undefined> => {
        if (isUndetectable === null || updating.current) return;

        const state = !isUndetectable;
        const version = changeVersion.current;
        const updateError = 'Could not update Undetectable mode. Try again.';
        updating.current = true;
        setIsUpdating(true);
        setError(null);

        try {
            const result = await window.electronAPI.setUndetectable(state);
            if (!result.success) {
                setError(result.error ?? updateError);
                return;
            }

            // An event may already have delivered a newer setting from another window.
            if (changeVersion.current === version) setIsUndetectable(state);
            return state;
        } catch {
            setError(updateError);
        } finally {
            updating.current = false;
            setIsUpdating(false);
        }
    };

    const shortcutIssue = visibility && !visibility.available
        ? visibility.accelerator
            ? `${acceleratorToKeys(visibility.accelerator).join('+')} is unavailable.`
            : 'Toggle Visibility has no shortcut.'
        : null;
    const recoveryHint = visibility?.keepTrayIcon
        ? 'Double-click the tray icon to reopen Natively.'
        : 'Launch Natively again to reopen the window.';
    const shortcutWarning = isUndetectable && shortcutIssue
        ? `${shortcutIssue} ${recoveryHint} Change the shortcut in Settings → Keybinds.`
        : null;

    return {
        isUndetectable,
        description: describeVisibility(visibility),
        shortcutIssue,
        recoveryHint,
        shortcutWarning,
        keepTrayIcon: visibility?.keepTrayIcon,
        setKeepTrayIcon,
        canToggle: isUndetectable !== null && !isUpdating,
        isBusy: isUpdating || (isUndetectable === null && !error),
        error,
        toggleUndetectable,
    };
}
