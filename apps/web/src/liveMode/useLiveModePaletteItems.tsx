import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  LIVE_MODE_IMPORTANCE_PRESETS,
  type LiveModeImportancePreset,
  liveModeImportancePreset,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowRightIcon, ChevronsUpIcon, ListEndIcon, RadioIcon } from "lucide-react";

import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../components/CommandPalette.logic";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { liveModeNext, liveModeSkip, setLiveModeActive } from "./liveModeActions";
import { changeLiveMode, useLiveModeState } from "./liveModeState";
import { useLiveModeStore } from "./liveModeStore";

const PRESETS = ["high", "normal", "low"] as const satisfies readonly LiveModeImportancePreset[];

/** Live mode's palette rows: none until the Labs switch is on. */
export function useLiveModePaletteItems(input: {
  readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null;
  readonly project: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null;
}): ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const gt = useGT();
  const state = useLiveModeState();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const active = useLiveModeStore((store) => store.active);
  if (state === null || !state.enabled) return [];

  const presetLabel = (preset: LiveModeImportancePreset) =>
    preset === "high"
      ? gt({ context: "importance level" })`High`
      : preset === "low"
        ? gt({ context: "importance level" })`Low`
        : gt({ context: "importance level" })`Normal`;

  const importanceMenu = (menu: {
    readonly value: string;
    readonly title: string;
    readonly rated: number | undefined;
    readonly clearTitle: string;
    readonly rate: (importance: number | null) => void;
  }): CommandPaletteSubmenuItem => {
    const current = menu.rated === undefined ? null : liveModeImportancePreset(menu.rated);
    return {
      kind: "submenu",
      value: menu.value,
      searchTerms: ["importance", "priority", "rate", "live mode", "queue"],
      title: menu.title,
      icon: <ChevronsUpIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <ChevronsUpIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: `${menu.value}:levels`,
          label: menu.title,
          items: [
            ...PRESETS.map((preset): CommandPaletteActionItem => ({
              kind: "action",
              value: `${menu.value}:${preset}`,
              title: presetLabel(preset),
              searchTerms: [preset, "importance"],
              icon: <ChevronsUpIcon className={ITEM_ICON_CLASS} />,
              titleTrailingContent:
                current === preset ? (
                  <span className="text-xs text-muted-foreground/70">
                    <T context="the importance level set now">Current</T>
                  </span>
                ) : undefined,
              run: async () => menu.rate(LIVE_MODE_IMPORTANCE_PRESETS[preset]),
            })),
            ...(menu.rated === undefined
              ? []
              : [
                  {
                    kind: "action",
                    value: `${menu.value}:clear`,
                    title: menu.clearTitle,
                    searchTerms: ["clear", "reset", "importance"],
                    icon: <ChevronsUpIcon className={ITEM_ICON_CLASS} />,
                    run: async () => menu.rate(null),
                  } satisfies CommandPaletteActionItem,
                ]),
          ],
        },
      ],
    };
  };

  const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    {
      kind: "action",
      value: "action:live-mode-toggle",
      searchTerms: ["live mode", "queue", "up next", "walk threads", "start", "stop"],
      title: active ? gt`Stop live mode` : gt`Start live mode`,
      icon: <RadioIcon className={ITEM_ICON_CLASS} />,
      run: async () => setLiveModeActive(!active),
    },
  ];
  if (active) {
    items.push(
      {
        kind: "action",
        value: "action:live-mode-next",
        searchTerms: ["live mode", "next thread", "queue", "up next"],
        title: gt`Live mode: go to the next thread`,
        icon: <ArrowRightIcon className={ITEM_ICON_CLASS} />,
        run: async () => liveModeNext(),
      },
      {
        kind: "action",
        value: "action:live-mode-skip",
        searchTerms: ["live mode", "skip thread", "later", "queue"],
        title: gt`Live mode: skip this thread for now`,
        icon: <ListEndIcon className={ITEM_ICON_CLASS} />,
        run: async () => liveModeSkip(),
      },
    );
  }
  const { thread, project } = input;
  if (thread !== null && thread.environmentId === environmentId) {
    items.push(
      importanceMenu({
        value: "action:live-mode-thread-importance",
        title: gt`Set thread importance`,
        rated: state.threads[thread.id]?.user,
        clearTitle: gt`Let AI decide`,
        rate: (importance) => changeLiveMode({ type: "thread", threadId: thread.id, importance }),
      }),
    );
  }
  if (project !== null && project.environmentId === environmentId) {
    items.push(
      importanceMenu({
        value: "action:live-mode-project-importance",
        title: gt`Set project importance`,
        rated: state.projects[project.id],
        clearTitle: gt`Reset to normal`,
        rate: (importance) =>
          changeLiveMode({ type: "project", projectId: project.id, importance }),
      }),
    );
  }
  return items;
}
