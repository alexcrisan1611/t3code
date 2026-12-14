import { useGT } from "gt-react";

import { SettingsRow } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Switch } from "../components/ui/switch";
import { changeLiveMode, useLiveModeState } from "./liveModeState";

/**
 * The Labs switch for live mode. It is kept by the server beside its settings, not in them,
 * so it shows only once the primary environment has answered with its live-mode state.
 */
export function LiveModeLabsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const state = useLiveModeState();
  if (state === null) return null;
  return (
    <SettingsRow
      {...searchableSetting("live-mode")}
      description={gt`Walk your threads in order of importance. An "Up next" list sits above the sidebar's threads and moves you on when the open thread stops needing you. Rate threads and projects from their right-click menus; unrated threads are rated by AI after each finished run, using your text generation model.`}
      control={
        <Switch
          checked={state.enabled}
          onCheckedChange={(checked) =>
            changeLiveMode({ type: "enabled", enabled: Boolean(checked) })
          }
          aria-label={gt`Live mode`}
        />
      }
    />
  );
}
