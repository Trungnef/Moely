import { useEffect, useRef, useState } from 'react';

export const UNDETECTABLE_DESCRIPTION = 'Uses system screen capture protection on Windows and macOS. Some screen-sharing apps can still capture Natively windows.';

export function useUndetectable() {
    const [isUndetectable, setIsUndetectable] = useState<boolean | null>(null);
    const [isUpdating, setIsUpdating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const changeVersion = useRef(0);
    const updating = useRef(false);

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

    return {
        isUndetectable,
        canToggle: isUndetectable !== null && !isUpdating,
        isBusy: isUpdating || (isUndetectable === null && !error),
        error,
        toggleUndetectable,
    };
}
