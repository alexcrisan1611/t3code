import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronsDownIcon, ChevronsUpIcon } from "lucide-react";

import { useLiveModeThreadStanding } from "./liveModeState";

/** Marks a list row whose thread is rated above or below ordinary; nothing for the rest. */
export function LiveModeImportanceMark(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const standing = useLiveModeThreadStanding(props.environmentId, props.threadId);
  if (standing === null) return null;
  const label = standing === "high" ? gt`High importance` : gt`Low importance`;
  const Icon = standing === "high" ? ChevronsUpIcon : ChevronsDownIcon;
  return (
    <span role="img" aria-label={label} className="me-1 inline-flex align-[-0.125em]">
      <Icon
        aria-hidden
        className={
          standing === "high" ? "size-3 text-warning-foreground" : "size-3 text-muted-foreground/70"
        }
      />
    </span>
  );
}
