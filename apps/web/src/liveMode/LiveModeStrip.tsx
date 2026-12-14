import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { liveQueueAfter, type LiveQueueReason } from "@t3tools/client-runtime/state/live-queue";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowRightIcon, ListEndIcon, RadioIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

import { Button } from "../components/ui/button";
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
  const { available, active, queue } = useLiveQueue();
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
  // thread that is already working never starts a countdown.
  const seen = useRef({ key: currentKey, inQueue });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts or cancels the module-level advance timer when the open thread enters or leaves the queue
  useEffect(() => {
    const before = seen.current;
    seen.current = { key: currentKey, inQueue };
    if (!active || currentKey === null || before.key !== currentKey) {
      cancelLiveModeCountdown();
      return;
    }
    if (before.inQueue && !inQueue) startLiveModeCountdown(currentKey);
    else if (!before.inQueue && inQueue) cancelLiveModeCountdown();
  }, [active, currentKey, inQueue]);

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

  return (
    <section aria-label={gt`Up next`} className="pb-1">
      <div className="relative rounded-lg border border-sidebar-border bg-sidebar-control-surface p-1">
        <div className="flex h-6 items-center gap-0.5 ps-2">
          <span className="min-w-0 flex-1 truncate text-2xs font-medium tracking-wide text-sidebar-muted-foreground uppercase">
            <T>Up next</T>
          </span>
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
            <T>All clear. Nothing else is waiting on you.</T>
          </p>
        ) : more > 0 ? (
          <p className="px-2 pt-0.5 pb-1 text-2xs text-sidebar-muted-foreground">
            <T>
              and <Var>{more}</Var> more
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
