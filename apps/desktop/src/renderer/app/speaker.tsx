import { createContext, useContext } from "react";

/** Who the person is talking with, and what the app calls itself there. */
export interface Speaker {
  name: string;
  /**
   * On the sessions side the app and its agent are both "dawg". In a chat with a dawg (Phase 6) the
   * dawg has a name of its own, and the app is "dawg-code", so "dawg" is never unclear.
   */
  app: string;
}

const DAWG: Speaker = { name: "dawg", app: "dawg" };

/** Set around a chat with a dawg; the transcript, the cards and the composer name it by it. */
export const SpeakerContext = createContext<Speaker>(DAWG);

/** The dawg the person talks with, by name; null on the sessions side. */
export function dawgOf(speaker: Speaker): string | null {
  return speaker.app === DAWG.app ? null : speaker.name;
}

export function useSpeaker(): Speaker {
  return useContext(SpeakerContext);
}
