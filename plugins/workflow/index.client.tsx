import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { Inbox, useWaitingCount } from "./client/inbox";
import { WorkflowSettingsScreen } from "./client/settings";

function InboxItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const waiting = useWaitingCount();
  return (
    <SidebarRow
      icon="Inbox"
      active={currentScreen?.screenId === "inbox"}
      onPress={() => openScreen({ screenId: "inbox" })}
      trailing={
        waiting > 0 ? (
          <Text style={{ color: theme.colors.accent, fontWeight: "600" }}>{waiting}</Text>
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
