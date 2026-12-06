import { useId } from "react";
import { Button, Icon } from "../ui/index.ts";
import modelStyles from "./Models.module.css";
import { ROSETTA_LINK, ROSETTA_TEXT, ROSETTA_TITLE } from "./text.ts";

/**
 * Settings → Models on the Intel app running through Rosetta on an Apple silicon Mac: no model
 * runs here, the Apple silicon download does, and servers work meanwhile. The link opens the
 * project's releases page in the browser; nothing is fetched.
 */
export function RosettaNotice(props: { onOpenReleases(): void }) {
  const titleId = useId();
  return (
    <section className={modelStyles.card} aria-labelledby={titleId}>
      <div className={`${modelStyles.row} ${modelStyles.rowTop}`}>
        <Icon name="alert" className={modelStyles.icon} />
        <div className={modelStyles.grow}>
          <h2 id={titleId} className={modelStyles.cardTitle}>
            {ROSETTA_TITLE}
          </h2>
          <p className={modelStyles.meta}>{ROSETTA_TEXT}</p>
        </div>
        <Button icon="external" onClick={props.onOpenReleases}>
          {ROSETTA_LINK}
        </Button>
      </div>
    </section>
  );
}
