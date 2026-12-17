import type { DawgState, SubagentColor } from "@dawg/protocol";
import { type CSSProperties, useState } from "react";
import { agentColorValue } from "../lib/agents.ts";
import { type FormPicture, imageKey } from "../state/dawgs.ts";
import { useAppStore } from "../state/store.ts";
import styles from "./DawgPicture.module.css";
import { HEADS, headName } from "./heads.ts";

export const PICTURE_SIZES = [16, 24, 30, 36, 40, 64, 84] as const;
export type PictureSize = (typeof PICTURE_SIZES)[number];

/** A picture in a form is drawn as one that is saved: the engine's kinds, and one chosen now. */
export type ShownPicture = FormPicture | { kind: "drawing"; drawing: string; color: SubagentColor };

export interface DawgPictureProps {
  picture: ShownPicture;
  size: PictureSize;
  /** Draws the state's mark at the corner. Resting has none. */
  state?: DawgState;
  /** The dawg's id, for an image that has no id of its own. */
  dawgId?: string;
  className?: string;
}

/** A state's mark is a shape of its own, so colour is never the only sign of it. */
const MARKS: Readonly<Record<DawgState, string | undefined>> = {
  resting: undefined,
  working: styles.working,
  "needs-you": styles["needs-you"],
  paused: styles.paused,
  "waiting-for-model": styles["waiting-for-model"],
  finished: styles.finished,
  failed: styles.failed,
};

/**
 * A dawg's picture with its state's mark. Decoration: the control or heading around it says the
 * dawg's name and state in words.
 */
export function DawgPicture(props: DawgPictureProps) {
  const { picture, size, state = "resting", dawgId = "" } = props;
  const saved = useAppStore((store) =>
    picture.kind === "image" ? store.dawgs.images[imageKey(dawgId, picture.id)] : undefined,
  );
  const given = picture.kind === "chosen" ? picture.image : saved;
  // One the browser cannot show is the drawing instead, as one on its way is.
  const [broken, setBroken] = useState<string | null>(null);
  const image = given !== undefined && given !== "" && given !== broken ? given : undefined;
  // An image on its way, or one that cannot be read, is the app's own head meanwhile.
  const color = picture.kind === "drawing" ? picture.color : "blue";
  const mark = MARKS[state];
  const classes = [styles.picture, styles[`s${size}`], state === "paused" && styles.dim];
  if (props.className !== undefined) classes.push(props.className);
  return (
    <span
      className={classes.filter(Boolean).join(" ")}
      style={{ "--c": agentColorValue(color) } as CSSProperties}
      data-picture={picture.kind === "drawing" ? headName(picture.drawing) : "image"}
      aria-hidden="true"
    >
      {image ? (
        <img
          className={styles.image}
          src={`data:image/png;base64,${image}`}
          alt=""
          onError={() => setBroken(image)}
        />
      ) : (
        <Head name={picture.kind === "drawing" ? picture.drawing : "bulldog"} size={size} />
      )}
      {mark !== undefined && <span className={`${styles.mark} ${mark}`} data-mark={state} />}
    </span>
  );
}

function Head(props: { name: string; size: PictureSize }) {
  const head = HEADS[headName(props.name)];
  return (
    <svg className={styles.head} viewBox="-3 -3 70 70" aria-hidden="true" focusable="false">
      <path className={styles.outline} d={head.outline} />
      <path d={head.lines} />
      {props.size >= 28 && head.cheek !== undefined && <path d={head.cheek} />}
      {props.size >= 40 && head.detail !== undefined && <path d={head.detail} />}
      <path className={styles.marks} d={head.marks} />
    </svg>
  );
}
