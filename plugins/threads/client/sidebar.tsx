import { useAgents, useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { sidebarState, threadSettings, type ThreadView } from "../shared/contracts";
import { nest } from "../shared/nest";
import { resolveIdle, threadStatus, type ThreadStatus } from "../shared/status";
import { useThreads } from "./data";

// A longer list pushes the workspaces off the screen, so it starts closed.
const SHORT_LIST = 8;

function useStatuses(threads: ThreadView[]): Map<string, ThreadStatus> {
  const byId = new Map(threads.map((thread) => [thread.agentId, thread]));
  const groups = useAgents({
    where: ({ id }) => byId.has(id),
    groupBy: (agent) => threadStatus(byId.get(agent.id)!, agent),
  });
  const statuses = groups.flatMap(({ key, items }) =>
    items.map(({ id }) => [id, key as ThreadStatus | "idle"] as const),
  );
  return resolveIdle(threads, new Map(statuses));
}

export function ThreadsItem({
  currentScreen,
  openScreen,
  theme,
  host,
  layout,
  navigation,
}: PluginSidebarItemProps) {
  const { threads } = useThreads();
  const statuses = useStatuses(threads);
  const settings = useSettings(threadSettings);
  const saved = useSettings(sidebarState);
  const nested = settings.status === "ready" && settings.values.sidebarThreads;
  const choice = saved.status === "ready" ? saved.values.open : null;
  const open = nested && threads.length > 0 && (choice ?? threads.length <= SHORT_LIST);
  const waiting = [...statuses.values()].filter((status) => status === "needs you").length;
  const small = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const color: Record<ThreadStatus, string> = {
    "needs you": theme.colors.statusWarning,
    working: theme.colors.statusSuccess,
    waiting: theme.colors.foregroundMuted,
    closing: theme.colors.foregroundMuted,
    paused: theme.colors.foregroundMuted,
  };
  const count = threads.length > 0 && (
    <Text accessibilityLabel={`${threads.length} open`} style={small}>
      {threads.length}
    </Text>
  );
  const toggle = nested && saved.status === "ready" && threads.length > 0 && (
    <Pressable
      role="button"
      aria-expanded={open}
      accessibilityLabel={open ? "Hide the threads" : "Show the threads"}
      hitSlop={12}
      onPress={() => void saved.save({ open: !open }, saved.revision)}
    >
      <Icon
        name={open ? "ChevronDown" : "ChevronRight"}
        size={16}
        color={theme.colors.foregroundMuted}
      />
    </Pressable>
  );
  return (
    <>
      <SidebarRow
        icon="GitBranch"
        active={currentScreen?.screenId === "threads"}
        onPress={() => openScreen({ screenId: "threads" })}
        trailing={
          count ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {nested && !open && waiting > 0 ? (
                <Text style={{ ...small, color: color["needs you"] }}>
                  {waiting === 1 ? "1 needs you" : `${waiting} need you`}
                </Text>
              ) : null}
              {count}
              {toggle}
            </View>
          ) : undefined
        }
      />
      {open
        ? nest(threads).map(({ thread, depth }) => {
            const status = statuses.get(thread.agentId);
            return (
              <Pressable
                key={thread.agentId}
                role="button"
                accessibilityLabel={`Open ${thread.title}${status ? `, ${status}` : ""}`}
                onPress={() =>
                  navigation?.openAgent({ serverId: host.id, agentId: thread.agentId })
                }
                style={({ pressed }) => ({
                  minHeight: layout.compact ? 44 : 32,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  // Lines up the first level with the label of the Threads row.
                  paddingLeft: (layout.compact ? 36 : 40) + Math.min(depth, 3) * 14,
                  paddingRight: layout.compact ? 8 : 16,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, color: theme.colors.foreground, fontSize: 14 }}
                >
                  {thread.title}
                </Text>
                {status ? <Text style={{ ...small, color: color[status] }}>{status}</Text> : null}
              </Pressable>
            );
          })
        : null}
    </>
  );
}
