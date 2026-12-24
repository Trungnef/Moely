// The input / output device chosen in Settings → Audio. AUTO (nothing saved)
// follows headphones and speakers as they are plugged in.
export const AUTO_DEVICE = 'default';

const KEYS = { input: 'preferredInputDeviceId', output: 'preferredOutputDeviceId' } as const;
const MIGRATED_KEY = 'natively_audio_auto_v1';

/**
 * Before Automatic existed the Windows output list had no "default" entry, so
 * picking any device pinned it for good and headphones plugged in later were
 * never heard. Those old pins are dropped once; a device picked after that stays.
 */
function dropOldPins(): void {
  if (localStorage.getItem(MIGRATED_KEY)) return;
  localStorage.removeItem(KEYS.input);
  localStorage.removeItem(KEYS.output);
  localStorage.setItem(MIGRATED_KEY, '1');
}

export function getDevicePref(kind: keyof typeof KEYS): string {
  dropOldPins();
  return localStorage.getItem(KEYS[kind]) || AUTO_DEVICE;
}

export function setDevicePref(kind: keyof typeof KEYS, id: string): void {
  dropOldPins();
  if (!id || id === AUTO_DEVICE) localStorage.removeItem(KEYS[kind]);
  else localStorage.setItem(KEYS[kind], id);
}
