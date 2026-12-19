/**
 * Phase 6, milestone 16: one switch of the design's "Working while you are away" (mockup .swr), as
 * Settings → General draws its switches: the title and the line under it name and describe it.
 */
import { Switch } from "radix-ui";
import { useId } from "react";
import page from "../settings/GeneralPage.module.css";

export function AwaySwitch(props: {
  title: string;
  text: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange(on: boolean): void;
}) {
  const id = useId();
  const titleId = useId();
  const textId = useId();
  return (
    <div className={page.switchRow}>
      <label htmlFor={id} className={page.switchText}>
        <span id={titleId} className={page.switchTitle}>
          {props.title}
        </span>
        <span id={textId} className={page.switchDescription}>
          {props.text}
        </span>
      </label>
      <Switch.Root
        id={id}
        className={page.switch}
        checked={props.checked}
        disabled={props.disabled === true}
        onCheckedChange={props.onCheckedChange}
        aria-labelledby={titleId}
        aria-describedby={textId}
      >
        <Switch.Thumb className={page.thumb} />
      </Switch.Root>
    </div>
  );
}
