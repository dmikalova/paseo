import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { startThread, type Role, type ThreadView } from "../shared/contracts";
import { nest } from "../shared/nest";
import { childrenText } from "../shared/status";
import { THREADS_KEY, useStatuses, useThreads, useUnread } from "./data";
import { StatusMark, statusCard, statusLabel, statusTextColor } from "./status";

const ROLES: { role: Role; label: string; hint: string }[] = [
  { role: "item", label: "Work", hint: "One piece of work, across all the repos that it needs." },
  { role: "parent", label: "Project", hint: "Owns a project or an initiative, and opens threads." },
  { role: "research", label: "Research", hint: "One question, on the research model." },
];

type Theme = PluginScreenProps["theme"];

function makeStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  return {
    page: { padding: compact ? 12 : 24, gap: 16, backgroundColor: c.surface0 },
    form: { gap: 10 },
    heading: { color: c.foreground, fontSize: 18, fontWeight: "600" as const },
    text: { color: c.foreground, fontSize: 14 },
    muted: { color: c.foregroundMuted, fontSize: 13 },
    row: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 8,
      alignItems: "center" as const,
    },
    input: {
      minHeight: 88,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      padding: 10,
      color: c.foreground,
      backgroundColor: c.surface1,
      fontSize: 14,
    },
    item: { minHeight: 44, width: 150 },
    card: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      padding: 12,
      gap: 4,
      backgroundColor: c.surface1,
    },
    title: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    // A touch target needs 44 points.
    button: {
      minHeight: 44,
      justifyContent: "center" as const,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      paddingHorizontal: 14,
    },
    chosen: { borderColor: c.accent, borderWidth: 2 },
    disabled: { opacity: 0.5 },
  };
}

type Styles = ReturnType<typeof makeStyles>;

function StartForm(props: { styles: Styles; onStarted: (agentId: string) => void }) {
  const { styles } = props;
  const [request, setRequest] = useState("");
  const [item, setItem] = useState("");
  const [role, setRole] = useState<Role>("item");
  const start = useRpc(startThread);
  const toast = useToast();
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => start({ request, role, ...(item.trim() ? { item: item.trim() } : {}) }),
    onSuccess: ({ agentId }) => {
      setRequest("");
      setItem("");
      void client.invalidateQueries({ queryKey: THREADS_KEY });
      props.onStarted(agentId);
    },
    onError: (error) => toast.error(error.message),
  });
  const disabled = mutation.isPending || request.trim() === "";
  return (
    <View style={styles.form}>
      <Text style={styles.heading}>New thread</Text>
      <View style={styles.row}>
        {ROLES.map((option) => (
          <Pressable
            key={option.role}
            role="button"
            aria-pressed={role === option.role}
            accessibilityLabel={option.label}
            onPress={() => setRole(option.role)}
            style={[styles.button, role === option.role && styles.chosen]}
          >
            <Text style={styles.text}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={styles.muted}>{ROLES.find((option) => option.role === role)!.hint}</Text>
      <TextInput
        accessibilityLabel="What do you want to do?"
        placeholder="What do you want to do?"
        placeholderTextColor={styles.muted.color}
        value={request}
        onChangeText={setRequest}
        multiline
        onKeyPress={
          // Web only: a native soft keyboard has no Shift+Enter, so Return stays a newline there.
          Platform.OS === "web"
            ? (event) => {
                // Enter submits, Shift+Enter inserts a newline.
                const key = event.nativeEvent as unknown as {
                  key: string;
                  shiftKey?: boolean;
                  isComposing?: boolean;
                  keyCode?: number;
                };
                if (key.key !== "Enter" || key.shiftKey || key.isComposing || key.keyCode === 229) {
                  return;
                }
                event.preventDefault();
                if (!disabled) mutation.mutate();
              }
            : undefined
        }
        style={styles.input}
      />
      <View style={styles.row}>
        <TextInput
          accessibilityLabel="Tracker item"
          placeholder="T-12 (optional)"
          placeholderTextColor={styles.muted.color}
          value={item}
          onChangeText={setItem}
          style={[styles.input, styles.item]}
        />
        <Pressable
          role="button"
          accessibilityLabel="Start"
          disabled={disabled}
          onPress={() => mutation.mutate()}
          style={[styles.button, styles.chosen, disabled && styles.disabled]}
        >
          <Text style={styles.text}>{mutation.isPending ? "Starting…" : "Start"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function details(thread: ThreadView, children: string): string {
  const parts: string[] = [thread.role === "parent" ? "project" : thread.role];
  if (thread.item) parts.push(thread.item);
  if (thread.repos.length > 0) parts.push(thread.repos.join(", "));
  if (thread.helpers.length > 0) parts.push(`helpers: ${thread.helpers.length}`);
  for (const { reason } of thread.waits) parts.push(`waits for ${reason}`);
  if (children) parts.push(`waits for ${children}`);
  if (thread.pausedUntil) {
    const until = new Date(thread.pausedUntil).toLocaleString([], {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    parts.push(`paused until ${until}`);
  }
  parts.push(`$${thread.costUsd.toFixed(2)}`);
  return parts.join(" · ");
}

export function Threads({ theme, layout, host, navigation }: PluginScreenProps) {
  const styles = makeStyles(theme, layout.compact);
  const { threads, error } = useThreads();
  const statuses = useStatuses(threads);
  const unread = useUnread(threads);
  const open = (agentId: string) => navigation?.openAgent({ serverId: host.id, agentId });
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <StartForm styles={styles} onStarted={open} />
      <Text style={styles.heading}>Open threads</Text>
      {error ? <Text style={styles.text}>The list did not load: {error.message}</Text> : null}
      {!error && threads.length === 0 ? <Text style={styles.muted}>No thread is open.</Text> : null}
      {nest(threads).map(({ thread, depth }) => {
        const status = statuses.get(thread.agentId);
        return (
          <Pressable
            key={thread.agentId}
            role="button"
            accessibilityLabel={`Open ${thread.title}${statusLabel(status, unread.has(thread.agentId))}`}
            onPress={() => open(thread.agentId)}
            style={[
              styles.card,
              statusCard(status, theme),
              { marginLeft: Math.min(depth, 3) * 16 },
            ]}
          >
            <View style={styles.title}>
              <StatusMark status={status} unread={unread.has(thread.agentId)} theme={theme} />
              <Text style={[styles.text, { flex: 1 }]}>{thread.title}</Text>
              {status ? (
                <Text style={[styles.muted, { color: statusTextColor(status, theme) }]}>
                  {status}
                </Text>
              ) : null}
            </View>
            <Text style={styles.muted}>
              {details(
                thread,
                status === "waiting" ? childrenText(thread.agentId, threads, statuses) : "",
              )}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
