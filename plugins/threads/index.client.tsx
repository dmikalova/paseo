import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { useThreads } from "./client/data";
import { ChatQuestions } from "./client/questions";
import { ThreadSettingsScreen } from "./client/settings";
import { Threads } from "./client/threads";
import { closeThread } from "./shared/contracts";

function ThreadsItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const count = useThreads().threads.length;
  return (
    <SidebarRow
      icon="GitBranch"
      active={currentScreen?.screenId === "threads"}
      onPress={() => openScreen({ screenId: "threads" })}
      trailing={
        count > 0 ? (
          <Text
            accessibilityLabel={`${count} open`}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
          >
            {count}
          </Text>
        ) : undefined
      }
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "threads", title: "Threads", Component: Threads });
  client.addSidebarHeaderItem({ id: "threads", title: "Threads", Component: ThreadsItem });
  client.addChatFooterItem({ id: "questions", Component: ChatQuestions });
  client.addSettingsScreen({
    id: "threads",
    title: "Threads",
    icon: "GitBranch",
    Component: ThreadSettingsScreen,
  });
  client.addCommandCenterItem({
    id: "new-thread",
    title: "New thread",
    icon: "GitBranch",
    keywords: ["thread", "project", "task", "research"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "threads" });
    },
  });
  client.addSlashCommand({
    name: "close-thread",
    description: "Check that all the work is live, then close this thread",
    argumentHint: "",
    context: "agent",
    async onSubmit({ agent, rpc }) {
      await rpc(closeThread, { agentId: agent.id });
    },
  });
  return () => {};
}
