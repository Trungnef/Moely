// Which devices "Automatic" audio uses, from what Windows says about the
// active endpoints (native describeAudioRoute). Pure, so it is unit-tested
// without audio hardware; main.ts does the capturing.

export interface AudioEndpoint {
  id: string;
  name: string;
  /** Windows EndpointFormFactor. */
  formFactor: number;
  bluetooth: boolean;
}

export interface AudioRouteInfo {
  defaultOutputId: string;
  defaultInputId: string;
  outputs: AudioEndpoint[];
  inputs: AudioEndpoint[];
}

export type OutputKind = 'headphones' | 'speakers' | 'unknown';

/** What the overlay and Settings show. */
export interface AudioRouteStatus {
  kind: OutputKind;
  outputName: string;
  micName: string;
  autoOutput: boolean;
  autoInput: boolean;
}

export function outputKind(endpoint: AudioEndpoint | undefined): OutputKind {
  switch (endpoint?.formFactor) {
    case 3: // headphones
    case 5: // headset
    case 6: // handset
      return 'headphones';
    case 1: // speakers
    case 2: // line out
    case 8: // S/PDIF
    case 9: // HDMI / DisplayPort
      return 'speakers';
    default:
      return 'unknown';
  }
}

const BUILT_IN_MIC = /microphone array|mic(rophone)? array|built[- ]?in|internal mic|realtek/i;

/**
 * The microphone Automatic should open: undefined = the Windows default.
 *
 * The one exception is a Bluetooth headset mic. Opening it moves the headset to
 * its call profile (16 kHz mono) and the interviewer's sound gets worse, both in
 * the user's ears and in the loopback we transcribe. The laptop's own mic hears
 * the user just as well, so use that when there is one.
 */
export function pickAutoMic(route: AudioRouteInfo): string | undefined {
  const current = route.inputs.find((d) => d.id === route.defaultInputId);
  if (!current?.bluetooth) return undefined;
  return route.inputs.find((d) => !d.bluetooth && BUILT_IN_MIC.test(d.name))?.name;
}

/** Identifies the mic pickAutoMic resolves to, so a change can be noticed. */
export function autoMicKey(route: AudioRouteInfo): string {
  return pickAutoMic(route) ?? `default:${route.defaultInputId}`;
}

export function describeRoute(
  route: AudioRouteInfo,
  capture: { outputId?: string | null; inputName?: string | null; autoOutput: boolean; autoInput: boolean },
): AudioRouteStatus {
  const output = route.outputs.find((d) => d.id === (capture.outputId || route.defaultOutputId))
    // A chosen device that was unplugged: the native capture falls back to the default.
    ?? route.outputs.find((d) => d.id === route.defaultOutputId);
  const input = route.inputs.find((d) => d.id === route.defaultInputId);
  return {
    kind: outputKind(output),
    outputName: output?.name ?? '',
    micName: capture.inputName || (capture.autoInput ? pickAutoMic(route) : undefined) || input?.name || '',
    autoOutput: capture.autoOutput,
    autoInput: capture.autoInput,
  };
}
