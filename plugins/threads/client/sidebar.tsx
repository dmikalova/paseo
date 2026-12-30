import { useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { sidebarState, threadSettings } from "../shared/contracts";
import { nest } from "../shared/nest";
import { useStatuses, useThreads, useUnread } from "./data";
import { StatusMark, statusLabel, statusTextColor } from "./status";

// A longer list pushes the workspaces off the screen, so it starts closed.
const SHORT_LIST = 8;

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
  const unread = useUnread(threads);
  const settings = useSettings(threadSettings);
  const saved = useSettings(sidebarState);
  const nested = settings.status === "ready" && settings.values.sidebarThreads;
  const choice = saved.status === "ready" ? saved.values.open : null;
  const open = nested && threads.length > 0 && (choice ?? threads.length <= SHORT_LIST);
  const waiting = [...statuses.values()].filter(
    (status) => status === "needs you" || status === "failed",
  ).length;
  const small = { color: theme.colors.foregroundMuted, fontSize: 12 };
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
                <Text style={{ ...small, color: theme.colors.statusWarning }}>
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
                accessibilityLabel={`Open ${thread.title}${statusLabel(status, unread.has(thread.agentId))}`}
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
                <StatusMark status={status} unread={unread.has(thread.agentId)} theme={theme} />
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, color: theme.colors.foreground, fontSize: 14 }}
                >
                  {thread.title}
                </Text>
                {status ? (
                  <Text style={{ ...small, color: statusTextColor(status, theme) }}>{status}</Text>
                ) : null}
              </Pressable>
            );
          })
        : null}
    </>
  );
}
