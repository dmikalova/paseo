import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { View } from "react-native";
import type { ThreadStatus } from "../shared/status";
import { PURPLE } from "./page";

type Theme = PluginHostProps["theme"];

// Paseo gives plugins only the text colors, so these copy statusDot* of its theme.ts.
// The plugin changes the running color of Paseo to purple.
const DOTS = {
  light: { warning: "#b37824", danger: "#f12e2f", running: PURPLE.light, tint: "1f" },
  dark: { warning: "#db932e", danger: "#f7796d", running: PURPLE.dark, tint: "29" },
};

// The part of the web animation API that the ring uses.
interface Turning {
  animate?(frames: object[], options: object): { startTime: number | null; cancel(): void };
}
interface MotionQuery {
  matchMedia?(query: string): { matches: boolean };
}

// The sizes of the marks in the sidebar of Paseo.
const SLOT = 14;
const RING = 12;
const DOT = 6;
const TURN_MS = 900;

const WAITING_RING = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="1.669 1.669" transform="rotate(-101.25 5 5)"/></svg>',
};

function dotColor(status: ThreadStatus, theme: Theme): string {
  const dots = DOTS[theme.appearance ?? "dark"];
  if (status === "needs you") return dots.warning;
  if (status === "failed") return dots.danger;
  return status === "paused" || status === "waiting" ? theme.colors.foregroundMuted : dots.running;
}

/** The dot colors are too light for small text, so text uses the status colors. */
export function statusTextColor(status: ThreadStatus, theme: Theme): string {
  if (status === "needs you") return theme.colors.statusWarning;
  return status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted;
}

/** The background and the border of a card in the color of its status. */
export function statusCard(status: ThreadStatus | undefined, theme: Theme) {
  if (!status || status === "paused" || status === "waiting") return {};
  const color = dotColor(status, theme);
  return {
    backgroundColor: `${color}${DOTS[theme.appearance ?? "dark"].tint}`,
    borderColor: `${color}80`,
  };
}

interface MarkProps {
  status: ThreadStatus;
  // The user did not open the thread since it stopped.
  unread: boolean;
  theme: Theme;
}

/** The status of a thread in words, for a screen reader. */
export function statusLabel(status: ThreadStatus | undefined, unread: boolean): string {
  if (!status) return "";
  return status === "needs you" && unread ? `, ${status}, unread` : `, ${status}`;
}

/** The status mark that Paseo shows for a workspace with the same status. */
export function StatusMark({
  status,
  ...rest
}: Omit<MarkProps, "status"> & { status: ThreadStatus | undefined }) {
  return (
    <View
      aria-hidden
      style={{ width: SLOT, height: SLOT, alignItems: "center", justifyContent: "center" }}
    >
      {status ? <Mark status={status} {...rest} /> : null}
    </View>
  );
}

function Mark({ status, unread, theme }: MarkProps) {
  const color = dotColor(status, theme);
  if (status === "waiting") return <Icon icon={WAITING_RING} size={10} color={color} />;
  if (status === "working" || status === "closing") return <RunningRing color={color} />;
  if (status === "needs you" && unread) {
    const stroke = { width: 1.5, borderRadius: 1, backgroundColor: theme.colors.surface0 };
    return (
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
          gap: 1,
          backgroundColor: color,
        }}
      >
        <View style={{ ...stroke, height: 4 }} />
        <View style={{ ...stroke, height: 1.5 }} />
      </View>
    );
  }
  return (
    <View
      style={{
        width: DOT,
        height: DOT,
        borderRadius: DOT / 2,
        backgroundColor: color,
        opacity: status === "paused" ? 0.5 : 1,
      }}
    />
  );
}

function RunningRing({ color }: { color: string }) {
  const arc = useRef<View>(null);
  useEffect(() => {
    // Only the web has this API. Native apps show the ring without motion.
    const node = arc.current as unknown as Turning | null;
    const still = (globalThis as MotionQuery).matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (!node?.animate || still) return;
    const turn = node.animate(
      [{ transform: "rotate(0deg)", easing: "steps(27)" }, { transform: "rotate(360deg)" }],
      { duration: TURN_MS, iterations: Infinity },
    );
    // A shared start keeps all rings in step.
    turn.startTime = 0;
    return () => turn.cancel();
  }, []);
  const ring = {
    position: "absolute" as const,
    width: RING,
    height: RING,
    borderRadius: RING / 2,
    borderWidth: 1.5,
  };
  return (
    <View style={{ width: RING, height: RING, alignItems: "center", justifyContent: "center" }}>
      <View style={{ ...ring, borderColor: color, opacity: 0.3 }} />
      <View
        ref={arc}
        style={{ ...ring, borderColor: "transparent", borderTopColor: color, opacity: 0.9 }}
      />
      <View style={{ width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: color }} />
    </View>
  );
}
