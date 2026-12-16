import {
  type ContextMenuItem,
  type EnvironmentId,
  LIVE_MODE_IMPORTANCE_PRESETS,
  type LiveModeImportancePreset,
  liveModeImportancePreset,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { changeLiveMode, readLiveModeState } from "./liveModeState";

const PREFIX = "importance:";
const PRESETS = ["high", "normal", "low"] as const satisfies readonly LiveModeImportancePreset[];

export type LiveModeMenuAction = `${typeof PREFIX}${LiveModeImportancePreset | "clear"}`;

export function isLiveModeMenuAction(value: string | null): value is LiveModeMenuAction {
  return value?.startsWith(PREFIX) === true;
}

function presetLabel(m: MessageResolver, preset: LiveModeImportancePreset): string {
  if (preset === "high") return m(msg({ context: "importance level" })`High`);
  if (preset === "low") return m(msg({ context: "importance level" })`Low`);
  return m(msg({ context: "importance level" })`Normal`);
}

function importanceItem(
  m: MessageResolver,
  rated: number | undefined,
  clearLabel: string,
): ContextMenuItem<LiveModeMenuAction | "importance"> {
  const current = rated === undefined ? null : liveModeImportancePreset(rated);
  return {
    id: "importance",
    label: m(msg("Importance")),
    separatorBefore: true,
    children: [
      ...PRESETS.map((preset) => ({
        id: `${PREFIX}${preset}` as const,
        label: presetLabel(m, preset),
        checked: current === preset,
      })),
      {
        id: `${PREFIX}clear` as const,
        label: clearLabel,
        separatorBefore: true,
        disabled: rated === undefined,
      },
    ],
  };
}

/** The thread's Importance submenu; empty where the environment has no live mode. */
export function liveModeThreadMenuItems(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<LiveModeMenuAction | "importance">> {
  const state = readLiveModeState(environmentId);
  if (state === null) return [];
  return [importanceItem(m, state.threads[threadId]?.user, m(msg("Let AI decide")))];
}

export function liveModeProjectMenuItems(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  m: MessageResolver,
): ReadonlyArray<ContextMenuItem<LiveModeMenuAction | "importance">> {
  const state = readLiveModeState(environmentId);
  if (state === null) return [];
  return [importanceItem(m, state.projects[projectId], m(msg("Reset to normal")))];
}

function chosenImportance(action: LiveModeMenuAction): number | null {
  const choice = action.slice(PREFIX.length) as LiveModeImportancePreset | "clear";
  return choice === "clear" ? null : LIVE_MODE_IMPORTANCE_PRESETS[choice];
}

export function applyLiveModeThreadMenuAction(threadId: ThreadId, action: LiveModeMenuAction) {
  changeLiveMode({ type: "thread", threadId, importance: chosenImportance(action) });
}

export function applyLiveModeProjectMenuAction(projectId: ProjectId, action: LiveModeMenuAction) {
  changeLiveMode({ type: "project", projectId, importance: chosenImportance(action) });
}
