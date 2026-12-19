import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { Inbox, useTaskCounts } from "./client/inbox";
import { WorkflowSettingsScreen } from "./client/settings";

function InboxItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { waiting, running } = useTaskCounts();
  const label = [
    waiting > 0 ? `${waiting} waiting` : null,
    running > 0 ? `${running} running` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <SidebarRow
      icon="Inbox"
      active={currentScreen?.screenId === "inbox"}
      onPress={() => openScreen({ screenId: "inbox" })}
      trailing={
        waiting > 0 || running > 0 ? (
          <View
            accessibilityLabel={label}
            style={{ flexDirection: "row", gap: 6, alignItems: "center" }}
          >
            {waiting > 0 ? (
              <Text style={{ color: theme.colors.accent, fontWeight: "600" }}>{waiting}</Text>
            ) : null}
            {running > 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {`▶ ${running}`}
              </Text>
            ) : null}
          </View>
        ) : undefined
      }
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "inbox", title: "Inbox", Component: Inbox });
  client.addSidebarHeaderItem({ id: "inbox", title: "Inbox", Component: InboxItem });
  client.addSettingsScreen({
    id: "workflow",
    title: "Workflow",
    icon: "Workflow",
    Component: WorkflowSettingsScreen,
  });
  client.addCommandCenterItem({
    id: "open-inbox",
    title: "Open the workflow Inbox",
    icon: "Inbox",
    keywords: ["workflow", "task", "approve"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "inbox" });
    },
  });
  return () => {};
}
