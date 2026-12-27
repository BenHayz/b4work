import { readStored, useStoredState } from "./useStoredState.ts";

// A soft sound for the end of the focus timer. Each browser has its own setting.

const CHIME_KEY = "b4work-focus-chime";
const NOTES_HZ = [523.25, 659.25];
const LASTS_MS = 1000;

// Older versions stored "on" and "off"
const isOn = (stored: unknown) => stored === true || stored === "on";

let audio: AudioContext | undefined;
let pause: ReturnType<typeof setTimeout> | undefined;

function wakeAudio(): AudioContext {
  audio ??= new AudioContext();
  void audio.resume();
  clearTimeout(pause);
  // Left awake, it would keep the speakers busy
  pause = setTimeout(() => void audio?.suspend(), LASTS_MS);
  return audio;
}

/** Safari only lets a page play something later if it gets ready for that during a click. */
export function prepareChime(): void {
  if (isOn(readStored(CHIME_KEY))) wakeAudio();
}

/** Plays two soft notes, if the user wants to hear them. */
export function playChime(): void {
  if (!isOn(readStored(CHIME_KEY))) return;
  const awake = wakeAudio();
  NOTES_HZ.forEach((frequency, idx) => {
    const start = awake.currentTime + idx * 0.18;
    const note = awake.createOscillator();
    const volume = awake.createGain();
    note.frequency.value = frequency;
    volume.gain.setValueAtTime(0.001, start);
    volume.gain.exponentialRampToValueAtTime(0.08, start + 0.04);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.55);
    note.connect(volume).connect(awake.destination);
    note.start(start);
    note.stop(start + 0.58);
  });
}

/** Whether there is a sound. Turning it on plays it once. */
export function useChime(): [isOn: boolean, turn: (on: boolean) => void] {
  const [value, setValue] = useStoredState(CHIME_KEY, isOn);
  return [
    value,
    (on) => {
      setValue(on);
      playChime();
    },
  ];
}
