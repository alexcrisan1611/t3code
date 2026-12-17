import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  LIVE_QUEUE_REASONS,
  liveQueueAfter,
  type LiveQueueReason,
} from "@t3tools/client-runtime/state/live-queue";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { LIVE_VOICE_VOICES, type LiveVoiceVoice, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  AudioLinesIcon,
  ListEndIcon,
  ListFilterIcon,
  MicIcon,
  MicOffIcon,
  RadioIcon,
  SpeechIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

import { Button } from "../components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useStableCallback } from "../hooks/useStableCallback";
import { cn } from "../lib/utils";
import { useQuietThreadShell } from "../state/entities";
import {
  cancelLiveModeCountdown,
  liveModeNext,
  liveModeShortcutLabel,
  liveModeSkip,
  registerLiveModeNavigator,
  setLiveModeActive,
  startLiveModeCountdown,
} from "./liveModeActions";
import { useLiveQueue } from "./liveModeState";
import { LIVE_MODE_COUNTDOWN_MS, useLiveModeStore } from "./liveModeStore";
import {
  chooseLiveVoice,
  liveVoiceOn,
  reportLiveVoiceScreen,
  startLiveVoice,
  stopLiveVoice,
  toggleLiveVoiceMute,
} from "./liveVoice";
import { type LiveVoicePhase, useLiveVoiceStore } from "./liveVoiceStore";

const UP_NEXT_COUNT = 3;

const REASON_TONE: Record<LiveQueueReason, string> = {
  approval: "text-warning-foreground",
  input: "text-warning-foreground",
  request: "text-warning-foreground",
  plan: "text-warning-foreground",
  failed: "text-destructive-foreground",
  done: "text-success-foreground",
  backlog: "text-sidebar-muted-foreground",
};

function useReasonLabel(): (reason: LiveQueueReason) => string {
  const gt = useGT();
  return (reason) => {
    switch (reason) {
      case "approval":
        return gt({ context: "why a thread waits: the agent asks permission" })`Approval`;
      case "input":
        return gt({ context: "why a thread waits: the agent asked the user" })`Question`;
      case "request":
        return gt({ context: "why a thread waits: a guest wrote a message" })`Guest`;
      case "plan":
        return gt({ context: "why a thread waits: the agent proposed a plan" })`Plan`;
      case "failed":
        return gt({ context: "why a thread waits: its run failed" })`Failed`;
      case "done":
        return gt({ context: "why a thread waits: its run finished unseen" })`Finished`;
      case "backlog":
        return gt({ context: "why a thread is listed: nothing is running in it" })`Idle`;
    }
  };
}

function QueueRow(props: {
  readonly lead: string;
  readonly title: string;
  readonly reason: string;
  readonly tone: string;
  readonly current?: boolean;
  readonly onOpen?: (() => void) | undefined;
}) {
  const content = (
    <>
      <span className="w-6 shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground">
        {props.lead}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-start",
          props.current ? "font-medium text-sidebar-foreground" : "text-sidebar-foreground/85",
        )}
      >
        {props.title}
      </span>
      <span className={cn("shrink-0 text-2xs", props.tone)}>{props.reason}</span>
    </>
  );
  const className = "flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-xs";
  return props.onOpen ? (
    <button
      type="button"
      onClick={props.onOpen}
      className={cn(
        className,
        "cursor-pointer hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
      )}
    >
      {content}
    </button>
  ) : (
    <div className={cn(className, props.current && "bg-sidebar-row-active")}>{content}</div>
  );
}

function StripAction(props: {
  readonly label: string;
  readonly hint: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup>{props.hint}</TooltipPopup>
    </Tooltip>
  );
}

/** Drains once from full to empty over the countdown. Hidden under reduced motion. */
function CountdownBar() {
  return (
    <span
      aria-hidden
      className="absolute inset-x-0 bottom-0 h-px overflow-hidden motion-reduce:hidden"
    >
      <span
        ref={(node) => {
          if (node === null) return;
          const frame = requestAnimationFrame(() => {
            node.style.transform = "scaleX(0)";
          });
          return () => cancelAnimationFrame(frame);
        }}
        className="block h-full origin-left bg-primary ease-linear transition-transform rtl:origin-right"
        style={{ transitionDuration: `${LIVE_MODE_COUNTDOWN_MS}ms` }}
      />
    </span>
  );
}

const VOICE_DOT: Record<LiveVoicePhase, string> = {
  connecting: "bg-sidebar-muted-foreground/60 motion-safe:animate-pulse",
  listening: "bg-info",
  hearing: "bg-info ring-2 ring-info/30",
  speaking: "bg-primary ring-2 ring-primary/30",
};

/** Which kinds of thread the queue shows. The choice stays on this device. */
function FilterMenu() {
  const gt = useGT();
  const reasonLabel = useReasonLabel();
  const hidden = useLiveModeStore((store) => store.hidden);
  const setShown = useLiveModeStore((store) => store.setShown);
  const showAll = useLiveModeStore((store) => store.showAll);
  const label =
    hidden.size === 0
      ? gt`Filter the queue`
      : gt`Filter the queue (${{ count: String(hidden.size) }} hidden)`;
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button size="icon-micro" variant={hidden.size > 0 ? "ghost" : "ghost-muted"} />
            }
            aria-label={label}
          />
        }
        label={label}
      >
        <span className="relative inline-flex">
          <ListFilterIcon />
          {hidden.size > 0 ? (
            <span
              aria-hidden
              className="absolute -end-0.5 -top-0.5 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </span>
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end" className="min-w-44">
        <MenuGroup>
          <MenuGroupLabel>
            <T context="heading of a list of thread states the queue can show">Show</T>
          </MenuGroupLabel>
          {LIVE_QUEUE_REASONS.map((reason) => (
            <MenuCheckboxItem
              key={reason}
              checked={!hidden.has(reason)}
              closeOnClick={false}
              onCheckedChange={(shown) => setShown(reason, shown)}
            >
              <span className="flex items-center gap-2">
                <span
                  aria-hidden
                  className={cn("size-1.5 rounded-full bg-current", REASON_TONE[reason])}
                />
                <span className="text-foreground">{reasonLabel(reason)}</span>
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem disabled={hidden.size === 0} onClick={showAll}>
          <T context="menu item: show threads in every state">Show all</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Lets the user pick the voice the agent speaks in. The names are the voice model's own. */
function VoiceMenu() {
  const gt = useGT();
  const voice = useLiveVoiceStore((store) => store.voice);
  const sound: Record<LiveVoiceVoice, string> = {
    Zephyr: gt({ context: "how a voice sounds" })`Bright`,
    Puck: gt({ context: "how a voice sounds" })`Upbeat`,
    Charon: gt({ context: "how a voice sounds" })`Informative`,
    Kore: gt({ context: "how a voice sounds" })`Firm`,
    Aoede: gt({ context: "how a voice sounds" })`Breezy`,
    Algenib: gt({ context: "how a voice sounds" })`Gravelly`,
    Achernar: gt({ context: "how a voice sounds" })`Soft`,
    Sulafat: gt({ context: "how a voice sounds" })`Warm`,
  };
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<Button size="icon-micro" variant="ghost-muted" />}
            aria-label={gt`Change the voice`}
          />
        }
        label={gt`Change the voice`}
      >
        <SpeechIcon />
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end" className="min-w-44">
        <MenuGroup>
          <MenuGroupLabel>
            <T context="heading of the list of voices the agent can speak in">Voice</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={voice}
            onValueChange={(value) => {
              const chosen = LIVE_VOICE_VOICES.find((candidate) => candidate === value);
              if (chosen !== undefined) chooseLiveVoice(chosen);
            }}
          >
            {LIVE_VOICE_VOICES.map((name) => (
              <MenuRadioItem key={name} value={name} closeOnClick>
                <span className="flex items-baseline gap-3">
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{sound[name]}</span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** The voice's state and its last words, with mute and stop beside them. */
function VoiceRow(props: {
  readonly phase: LiveVoicePhase;
  readonly muted: boolean;
  readonly caption: string | null;
  readonly fromUser: boolean;
}) {
  const gt = useGT();
  const state = props.muted
    ? gt({ context: "voice state: the microphone is off" })`Muted`
    : props.phase === "connecting"
      ? gt({ context: "voice state" })`Connecting…`
      : props.phase === "hearing"
        ? gt({ context: "voice state: the user is speaking" })`Hearing you`
        : props.phase === "speaking"
          ? gt({ context: "voice state: the agent is speaking" })`Speaking`
          : gt({ context: "voice state: waiting for the user to speak" })`Listening`;
  return (
    <div role="status" className="mb-1 rounded-md bg-sidebar-row-active ps-2 pe-0.5 text-xs">
      <div className="flex h-7 items-center gap-1.5">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full transition-[background-color,box-shadow] duration-200",
            props.muted ? "bg-sidebar-muted-foreground/50" : VOICE_DOT[props.phase],
          )}
        />
        <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{state}</span>
        <VoiceMenu />
        <StripAction
          label={props.muted ? gt`Unmute the microphone` : gt`Mute the microphone`}
          hint={
            props.muted
              ? gt`Unmute (${{ shortcut: liveModeShortcutLabel("mute") }})`
              : gt`Mute (${{ shortcut: liveModeShortcutLabel("mute") }})`
          }
          onClick={toggleLiveVoiceMute}
        >
          {props.muted ? <MicOffIcon /> : <MicIcon />}
        </StripAction>
        <StripAction label={gt`Stop voice`} hint={gt`Stop voice`} onClick={stopLiveVoice}>
          <SquareIcon />
        </StripAction>
      </div>
      {/* Three lines are held from the start, so the queue below does not jump as words arrive. */}
      <p
        className={cn(
          "line-clamp-3 h-12 pe-1.5 text-2xs leading-4 text-pretty",
          props.caption === null || props.fromUser
            ? "text-sidebar-muted-foreground"
            : "text-sidebar-foreground/85",
        )}
      >
        {props.caption ?? <T>Say “next” or “skip”, or just answer the thread.</T>}
      </p>
    </div>
  );
}

/**
 * The "Up next" strip above the thread list. With the Labs switch on it offers to start live
 * mode; while this device walks the queue it lists the thread on screen and the three after it,
 * and moves on by itself once the thread on screen stops needing the user.
 */
export function LiveModeStrip(props: {
  readonly routeThreadRef: ScopedThreadRef | null;
  readonly readRouteThreadKey: () => string | null;
  readonly navigateToThread: (threadRef: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const reasonLabel = useReasonLabel();
  const { available, active, queue, hidden } = useLiveQueue();
  const countdown = useLiveModeStore((store) => store.countdown);
  const currentThread = useQuietThreadShell(active ? props.routeThreadRef : null);
  const currentKey = props.routeThreadRef === null ? null : scopedThreadKey(props.routeThreadRef);
  const currentEntry = currentKey === null ? undefined : queue.find((e) => e.key === currentKey);
  const inQueue = currentEntry !== undefined;

  const readKey = useStableCallback(props.readRouteThreadKey);
  const navigate = useStableCallback((threadRef: ScopedThreadRef) => {
    void props.navigateToThread(threadRef);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lends this sidebar's router to the module-level live mode actions
  useEffect(
    () => registerLiveModeNavigator({ currentKey: readKey, navigate }),
    [readKey, navigate],
  );

  // The queue moves on only when it sees the thread on screen stop needing the user: opening a
  // thread that is already working never starts a countdown. With the voice on, the agent is
  // told instead, and hands the thread over by speaking.
  const order = queue.map((entry) => `${entry.key}:${entry.reason}`).join("|");
  const seen = useRef({ key: currentKey, inQueue, order });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts or cancels the module-level advance timer, or tells the voice session, when the open thread enters or leaves the queue
  useEffect(() => {
    const before = seen.current;
    seen.current = { key: currentKey, inQueue, order };
    if (!active || currentKey === null || before.key !== currentKey) {
      cancelLiveModeCountdown();
      if (active && before.key !== currentKey) reportLiveVoiceScreen("navigated");
      return;
    }
    if (before.inQueue && !inQueue) {
      if (liveVoiceOn()) reportLiveVoiceScreen("released");
      else startLiveModeCountdown(currentKey);
    } else {
      if (!before.inQueue && inQueue) cancelLiveModeCountdown();
      if (before.order !== order) reportLiveVoiceScreen("queue");
    }
  }, [active, currentKey, inQueue, order]);

  const voicePhase = useLiveVoiceStore((store) => store.phase);
  const voiceMuted = useLiveVoiceStore((store) => store.muted);
  const voiceCaption = useLiveVoiceStore((store) => store.caption);
  const askingConsent = useLiveVoiceStore((store) => store.askingConsent);

  if (!available) return null;

  if (!active) {
    return (
      <div className="pb-1">
        <button
          type="button"
          onClick={() => setLiveModeActive(true)}
          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <RadioIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <span className="min-w-0 flex-1 truncate text-start">
            <T>Start live mode</T>
          </span>
          <span className="shrink-0 text-2xs font-normal text-sidebar-muted-foreground">
            {liveModeShortcutLabel("toggle")}
          </span>
        </button>
      </div>
    );
  }

  const after = liveQueueAfter(queue, currentKey);
  const upNext = after.slice(0, UP_NEXT_COUNT);
  const more = after.length - upNext.length;
  const hiddenCount = hidden.filter((entry) => entry.key !== currentKey).length;

  return (
    <section aria-label={gt`Up next`} className="pb-1">
      <div className="relative rounded-lg border border-sidebar-border bg-sidebar-control-surface p-1">
        <div className="flex h-6 items-center gap-0.5 ps-2">
          <span className="min-w-0 flex-1 truncate text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
            <T>Up next</T>
          </span>
          <FilterMenu />
          {voicePhase === null ? (
            <StripAction
              label={gt`Talk through the queue`}
              hint={gt`Talk through the queue`}
              onClick={() => void startLiveVoice()}
            >
              <AudioLinesIcon />
            </StripAction>
          ) : null}
          <StripAction
            label={gt`Go to the next thread`}
            hint={gt`Next (${{ shortcut: liveModeShortcutLabel("next") }})`}
            disabled={after.length === 0}
            onClick={liveModeNext}
          >
            <ArrowRightIcon className="rtl:-scale-x-100" />
          </StripAction>
          <StripAction
            label={gt`Skip this thread for now`}
            hint={gt`Skip for now (${{ shortcut: liveModeShortcutLabel("skip") }})`}
            disabled={after.length === 0}
            onClick={liveModeSkip}
          >
            <ListEndIcon />
          </StripAction>
          <StripAction
            label={gt`Stop live mode`}
            hint={gt`Stop live mode (${{ shortcut: liveModeShortcutLabel("toggle") }})`}
            onClick={() => setLiveModeActive(false)}
          >
            <XIcon />
          </StripAction>
        </div>
        {askingConsent ? (
          <div className="mb-1 rounded-md bg-sidebar-row-active p-2 text-xs text-sidebar-foreground">
            <p className="text-pretty">
              <T>
                Voice sends what the microphone hears as speech, and parts of the threads it talks
                about, to Google Gemini.
              </T>
            </p>
            <div className="mt-2 flex justify-end gap-1">
              <Button
                size="micro"
                variant="ghost"
                onClick={() => useLiveVoiceStore.getState().set({ askingConsent: false })}
              >
                <T>Not now</T>
              </Button>
              <Button
                size="micro"
                onClick={() => {
                  useLiveVoiceStore.getState().consent();
                  void startLiveVoice();
                }}
              >
                <T>Turn on voice</T>
              </Button>
            </div>
          </div>
        ) : null}
        {voicePhase !== null ? (
          <VoiceRow
            phase={voicePhase}
            muted={voiceMuted}
            caption={voiceCaption?.text ?? null}
            fromUser={voiceCaption?.speaker === "user"}
          />
        ) : null}
        {currentThread !== null ? (
          <QueueRow
            current
            lead={gt({ context: "label of the thread open now, in a queue" })`Now`}
            title={currentThread.title}
            reason={
              currentEntry
                ? reasonLabel(currentEntry.reason)
                : isThreadWorking(currentThread)
                  ? gt({ context: "thread state: the agent is at work" })`Working`
                  : ""
            }
            tone={currentEntry ? REASON_TONE[currentEntry.reason] : REASON_TONE.backlog}
          />
        ) : null}
        {upNext.map((entry, index) => (
          <QueueRow
            key={entry.key}
            lead={String(index + 1)}
            title={entry.thread.title}
            reason={reasonLabel(entry.reason)}
            tone={REASON_TONE[entry.reason]}
            onOpen={() => {
              cancelLiveModeCountdown();
              void props.navigateToThread(
                scopeThreadRef(entry.thread.environmentId, entry.thread.id),
              );
            }}
          />
        ))}
        {after.length === 0 ? (
          <p className="px-2 py-1.5 text-xs text-sidebar-muted-foreground">
            {hiddenCount > 0 ? (
              <T>Nothing else to show. The filter hides the rest.</T>
            ) : (
              <T>All clear. Nothing else is waiting on you.</T>
            )}
          </p>
        ) : more > 0 ? (
          <p className="px-2 pt-0.5 pb-1 text-2xs text-sidebar-muted-foreground">
            <T>
              and <Var>{more}</Var> more
            </T>
          </p>
        ) : null}
        {hiddenCount > 0 ? (
          <p className="px-2 pb-1 text-2xs text-sidebar-muted-foreground">
            <T>
              Hidden by the filter: <Var>{hiddenCount}</Var>
            </T>
          </p>
        ) : null}
        {countdown !== null ? (
          <div
            role="status"
            className="relative mt-1 flex h-7 items-center gap-1.5 overflow-hidden rounded-md bg-sidebar-row-active ps-2 pe-1 text-xs"
          >
            <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
              <T>
                Moving to <Var>{countdown.title}</Var>
              </T>
            </span>
            <Button size="micro" variant="ghost" onClick={cancelLiveModeCountdown}>
              <T context="button: stay on this thread, do not move on">Stay</T>
            </Button>
            <CountdownBar key={countdown.endsAt} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
