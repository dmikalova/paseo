import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Markdown,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import {
  actOnTask,
  cardActions,
  listTasks,
  skipTask,
  startTask,
  type Action,
  type TaskView,
  type UsageSummary,
} from "../shared/contracts";

type Theme = PluginScreenProps["theme"];

function makeStyles(theme: Theme, compact: boolean) {
  const c = theme.colors;
  return {
    page: { padding: compact ? 12 : 24, gap: 20, backgroundColor: c.surface0 },
    heading: { color: c.foreground, fontSize: 18, fontWeight: "600" as const },
    project: {
      color: c.foregroundMuted,
      fontSize: 13,
      fontWeight: "600" as const,
      textTransform: "uppercase" as const,
      letterSpacing: 0.5,
    },
    text: { color: c.foreground, fontSize: 14 },
    muted: { color: c.foregroundMuted, fontSize: 13 },
    label: { color: c.foregroundMuted, fontSize: 12, marginBottom: 4 },
    card: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      padding: 12,
      gap: 8,
      backgroundColor: c.surface1,
    },
    focus: { borderColor: c.accent, borderWidth: 2 },
    row: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 8,
      alignItems: "center" as const,
    },
    chip: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 12,
      paddingHorizontal: 8,
      paddingVertical: 2,
      backgroundColor: c.surface2,
    },
    chipText: { color: c.foregroundMuted, fontSize: 12 },
    input: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 6,
      padding: 8,
      color: c.foreground,
      backgroundColor: c.surface0,
      minHeight: 36,
    },
    button: {
      borderRadius: 6,
      paddingHorizontal: 12,
      minHeight: 32,
      justifyContent: "center" as const,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface2,
    },
    primary: { backgroundColor: c.accent, borderColor: c.accent },
    buttonText: { color: c.foreground, fontSize: 13, fontWeight: "500" as const },
    primaryText: { color: c.accentForeground },
    disabled: { opacity: 0.4 },
    // Read by a screen reader, not shown.
    hidden: {
      position: "absolute" as const,
      width: 1,
      height: 1,
      overflow: "hidden" as const,
      opacity: 0,
    },
  };
}
type Styles = ReturnType<typeof makeStyles>;

function Button(props: {
  label: string;
  onPress: () => void;
  styles: Styles;
  primary?: boolean;
  disabled?: boolean;
}) {
  const { styles } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.button, props.primary && styles.primary, props.disabled && styles.disabled]}
    >
      <Text style={[styles.buttonText, props.primary && styles.primaryText]}>{props.label}</Text>
    </Pressable>
  );
}

function Chip({ text, styles }: { text: string; styles: Styles }) {
  return (
    <View style={styles.chip}>
      <Text style={styles.chipText}>{text}</Text>
    </View>
  );
}

function tokensText(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}

// Paid cost and tokens, then the cost that local work saved and its tokens.
function usageText(usage: UsageSummary): string {
  const paid = `$${usage.paidUsd.toFixed(2)} · ${tokensText(usage.paidTokens)} tokens`;
  if (usage.localTokens === 0) return paid;
  const local = `−$${usage.localSavedUsd.toFixed(2)} local · ${tokensText(usage.localTokens)} tokens`;
  return `${paid} | ${local}`;
}

function queuedText(queued: NonNullable<TaskView["queued"]>): string {
  if (!queued.until) return `queued · ${queued.lane} #${queued.position}`;
  const until = new Date(queued.until).toLocaleString([], {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  return `paused until ${until}`;
}

function Meta({ task, styles }: { task: TaskView; styles: Styles }) {
  return (
    <View style={styles.row}>
      {task.tier ? <Chip text={task.tier} styles={styles} /> : null}
      <Chip text={task.phase} styles={styles} />
      {task.queued ? (
        <Chip text={queuedText(task.queued)} styles={styles} />
      ) : task.activeProfile ? (
        <Chip text={task.activeProfile} styles={styles} />
      ) : null}
      <Text style={styles.muted}>{usageText(task.usage)}</Text>
      {task.lastCheck ? (
        <Text style={styles.muted}>
          check {task.lastCheck.ok ? "passed" : "failed"} ({task.checkAttempts})
        </Text>
      ) : null}
    </View>
  );
}

// The repo comes first, so a card tells which project it is before what it does.
function Project({ task, styles }: { task: TaskView; styles: Styles }) {
  return task.repo ? <Text style={styles.project}>{task.repo}</Text> : null;
}

function Links({ task, styles }: { task: TaskView; styles: Styles }) {
  if (!task.prUrl && !task.notionUrl) return null;
  return (
    <View style={styles.row}>
      {task.prUrl ? (
        <ExternalLink href={task.prUrl}>
          <Text style={styles.text}>Open PR</Text>
        </ExternalLink>
      ) : null}
      {task.notionUrl ? (
        <ExternalLink href={task.notionUrl}>
          <Text style={styles.text}>Roadmap row</Text>
        </ExternalLink>
      ) : null}
    </View>
  );
}

function WaitCard(props: {
  task: TaskView;
  styles: Styles;
  onAct: (action: Action, note: string) => void;
  onTalk?: (agentId: string) => void;
  onStartOver?: () => void;
  onLater?: () => void;
  busy: boolean;
}) {
  const { task, styles } = props;
  const [note, setNote] = useState("");
  const wait = task.wait!;
  const buttons = cardActions[wait.kind];
  const talkTo = wait.agentId ?? task.activeAgentId;
  return (
    <View role="region" accessibilityLabel="Needs you" style={[styles.card, styles.focus]}>
      <Project task={task} styles={styles} />
      <Text style={styles.heading}>{task.title}</Text>
      <Meta task={task} styles={styles} />
      {/* An agent reply is the whole card, like a chat message. A card that the
          workflow writes, such as a failed check, leads with its message. */}
      {wait.reply && wait.detail ? null : <Text style={styles.text}>{wait.message}</Text>}
      {wait.detail ? <Markdown>{wait.detail}</Markdown> : null}
      <Links task={task} styles={styles} />
      <View>
        <Text style={styles.label}>Note (sent with the action you choose)</Text>
        <TextInput
          accessibilityLabel="Note"
          value={note}
          onChangeText={setNote}
          multiline
          style={styles.input}
        />
      </View>
      <View style={styles.row}>
        {buttons.map((button, index) => (
          <Button
            key={button.action}
            label={note.trim() && button.noteLabel ? button.noteLabel : button.label}
            primary={index === 0}
            styles={styles}
            disabled={props.busy || (button.needsNote === true && note.trim() === "")}
            onPress={() => {
              props.onAct(button.action, note);
              setNote("");
            }}
          />
        ))}
        {talkTo && props.onTalk ? (
          <Button label="Open agent" styles={styles} onPress={() => props.onTalk?.(talkTo)} />
        ) : null}
        {props.onStartOver ? (
          <Button
            label="Start over"
            styles={styles}
            disabled={props.busy}
            onPress={props.onStartOver}
          />
        ) : null}
        {props.onLater ? (
          <Button label="Later" styles={styles} disabled={props.busy} onPress={props.onLater} />
        ) : null}
      </View>
    </View>
  );
}

// A waiting task that is not the card yet. You act on it when it is the card.
function UpNextRow(props: { task: TaskView; styles: Styles; onTalk?: (agentId: string) => void }) {
  const { task, styles } = props;
  const talkTo = task.wait?.agentId ?? task.activeAgentId;
  return (
    <View style={styles.card}>
      <Project task={task} styles={styles} />
      <Text style={styles.text}>{task.title}</Text>
      <View style={styles.row}>
        <Meta task={task} styles={styles} />
        {task.skipped ? <Chip text="Later" styles={styles} /> : null}
      </View>
      <Text style={styles.muted} numberOfLines={1}>
        {task.wait?.message}
      </Text>
      {talkTo && props.onTalk ? (
        <View style={styles.row}>
          <Button label="Open agent" styles={styles} onPress={() => props.onTalk?.(talkTo)} />
        </View>
      ) : null}
    </View>
  );
}

function RunningRow({
  task,
  styles,
  busy,
  onTalk,
  onStop,
  onStartAgain,
}: {
  task: TaskView;
  styles: Styles;
  busy?: boolean;
  onTalk?: (agentId: string) => void;
  onStop?: () => void;
  onStartAgain?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const last = task.log[task.log.length - 1];
  return (
    <View style={styles.card}>
      <Project task={task} styles={styles} />
      <Text style={styles.text}>{task.title}</Text>
      <Meta task={task} styles={styles} />
      {last ? <Text style={styles.muted}>{last.text}</Text> : null}
      {confirming ? (
        <View style={styles.row}>
          <Text style={styles.text}>Stop this task? Its agents stop and the task closes.</Text>
          <Button
            label="Stop task"
            primary
            disabled={busy}
            styles={styles}
            onPress={() => {
              setConfirming(false);
              onStop?.();
            }}
          />
          <Button label="Cancel" styles={styles} onPress={() => setConfirming(false)} />
        </View>
      ) : (
        <View style={styles.row}>
          {task.activeAgentId && onTalk ? (
            <Button
              label="Open agent"
              styles={styles}
              onPress={() => onTalk(task.activeAgentId!)}
            />
          ) : null}
          {onStop ? (
            <Button label="Stop" styles={styles} onPress={() => setConfirming(true)} />
          ) : null}
          {onStartAgain ? (
            <Button label="Start again" styles={styles} disabled={busy} onPress={onStartAgain} />
          ) : null}
          <Links task={task} styles={styles} />
        </View>
      )}
    </View>
  );
}

// The task field grows with its text up to this height, then scrolls.
const MIN_INPUT = 72;
const MAX_INPUT = 480;

// On the web the TextInput ref is the textarea element.
type WebTextArea = {
  style: { height: string };
  scrollHeight: number;
  offsetHeight: number;
  clientHeight: number;
};

// Returns the height that fits the text. On the web, the size event reports
// the box height, not the text height, so the hook measures the textarea
// after it shrinks to one row.
function useFitHeight(text: string) {
  const ref = useRef<NativeTextInput>(null);
  const [height, setHeight] = useState(MIN_INPUT);
  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    const element = ref.current as unknown as WebTextArea | null;
    if (!element?.style) return;
    const previous = element.style.height;
    element.style.height = "0px";
    const borders = element.offsetHeight - element.clientHeight;
    const fit = element.scrollHeight + borders;
    element.style.height = previous;
    setHeight(Math.min(MAX_INPUT, Math.max(MIN_INPUT, fit)));
  }, [text]);
  const onContentSizeChange =
    Platform.OS === "web"
      ? undefined
      : (event: { nativeEvent: { contentSize: { height: number } } }) =>
          setHeight(
            Math.min(MAX_INPUT, Math.max(MIN_INPUT, event.nativeEvent.contentSize.height + 20)),
          );
  return { ref, height, onContentSizeChange };
}

function NewTask({ styles }: { styles: Styles }) {
  const start = useRpc(startTask);
  const client = useQueryClient();
  const toast = useToast();
  const [request, setRequest] = useState("");
  const [notionUrl, setNotionUrl] = useState("");
  const fit = useFitHeight(request);
  const mutation = useMutation({
    mutationFn: () => start({ request: request.trim(), notionUrl: notionUrl.trim() || undefined }),
    onSuccess: () => {
      setRequest("");
      setNotionUrl("");
      toast.show("Intake started", { variant: "success" });
      void client.invalidateQueries({ queryKey: ["workflow"] });
    },
    onError: (error) => toast.show(String(error), { variant: "error" }),
  });
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>New task</Text>
      <View>
        <Text style={styles.label}>What to do</Text>
        <TextInput
          accessibilityLabel="What to do"
          value={request}
          onChangeText={setRequest}
          multiline
          ref={fit.ref}
          onContentSizeChange={fit.onContentSizeChange}
          style={[styles.input, { height: fit.height }]}
        />
      </View>
      <View>
        <Text style={styles.label}>Roadmap row URL (optional)</Text>
        <TextInput
          accessibilityLabel="Roadmap row URL"
          value={notionUrl}
          onChangeText={setNotionUrl}
          autoCapitalize="none"
          style={styles.input}
        />
      </View>
      <View style={styles.row}>
        <Button
          label={mutation.isPending ? "Starting…" : "Start intake"}
          primary
          styles={styles}
          disabled={mutation.isPending || request.trim() === ""}
          onPress={() => mutation.mutate()}
        />
      </View>
    </View>
  );
}

export function Inbox({ theme, layout, navigation }: PluginScreenProps) {
  const styles = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);
  const list = useRpc(listTasks);
  const act = useRpc(actOnTask);
  const client = useQueryClient();
  const toast = useToast();
  const [showFinished, setShowFinished] = useState(false);
  const query = useQuery({
    queryKey: ["workflow", "tasks", showFinished],
    queryFn: () => list({ includeFinished: showFinished }),
    refetchInterval: 5000,
  });
  const mutation = useMutation({
    mutationFn: (input: { taskId: string; action: Action; note: string }) =>
      act({ taskId: input.taskId, action: input.action, note: input.note.trim() || undefined }),
    onSuccess: (result) => {
      toast.show(result.message, { variant: result.ok ? "success" : "error" });
      void client.invalidateQueries({ queryKey: ["workflow"] });
    },
    onError: (error) => toast.show(String(error), { variant: "error" }),
  });
  const skip = useRpc(skipTask);
  const later = useMutation({
    mutationFn: (input: { taskId: string }) => skip(input),
    onSuccess: () => void client.invalidateQueries({ queryKey: ["workflow"] }),
    onError: (error) => toast.show(String(error), { variant: "error" }),
  });
  // Older hosts have no navigation, so the cards hide the agent button there.
  const talk = navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined;
  const start = useRpc(startTask);
  // Starts a new task with the same request, and closes the old one if it is
  // still open.
  const restart = useMutation({
    mutationFn: async (task: TaskView) => {
      await start({ request: task.request, notionUrl: task.notionUrl ?? undefined });
      if (task.phase !== "done" && task.phase !== "closed") {
        await act({ taskId: task.id, action: "deny" });
      }
    },
    onSuccess: () => {
      toast.show("Intake started again", { variant: "success" });
      void client.invalidateQueries({ queryKey: ["workflow"] });
    },
    onError: (error) => toast.show(String(error), { variant: "error" }),
  });

  const tasks = query.data?.tasks ?? [];
  // The server sends the waiting tasks in queue order. The first is the card.
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const queue = (query.data?.queue ?? []).flatMap((id) => byId.get(id) ?? []);
  const [focus, ...upNext] = queue;
  const running = tasks.filter((t) => !t.wait && t.phase !== "done" && t.phase !== "closed");
  const finished = tasks.filter((t) => t.phase === "done" || t.phase === "closed");
  // Only the task whose action runs is busy, so the next card works at once.
  const busy = (id: string) =>
    (mutation.isPending && mutation.variables?.taskId === id) ||
    (restart.isPending && restart.variables?.id === id) ||
    (later.isPending && later.variables?.taskId === id);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.heading}>
        {focus ? `Needs you · 1 of ${queue.length}` : "Needs you"}
      </Text>
      {/* A screen reader announces the next task. The count alone may not
          change, so the text names the task. Keyboard focus stays put,
          because you may be typing a new task. */}
      <Text aria-live="polite" style={styles.hidden}>
        {focus ? `Needs you: ${focus.title}, 1 of ${queue.length}` : "Nothing waits for you."}
      </Text>
      {query.isError ? <Text style={styles.text}>{String(query.error)}</Text> : null}
      {focus ? (
        <WaitCard
          key={focus.id}
          task={focus}
          styles={styles}
          busy={busy(focus.id)}
          onTalk={talk}
          onStartOver={focus.phase === "intake" ? () => restart.mutate(focus) : undefined}
          onLater={upNext.length > 0 ? () => later.mutate({ taskId: focus.id }) : undefined}
          onAct={(action, note) => mutation.mutate({ taskId: focus.id, action, note })}
        />
      ) : (
        <Text style={styles.muted}>Nothing waits for you.</Text>
      )}

      <NewTask styles={styles} />

      {upNext.length > 0 ? <Text style={styles.heading}>Up next ({upNext.length})</Text> : null}
      {upNext.map((task) => (
        <UpNextRow key={task.id} task={task} styles={styles} onTalk={talk} />
      ))}

      <Text style={styles.heading}>Running ({running.length})</Text>
      {running.map((task) => (
        <RunningRow
          key={task.id}
          task={task}
          styles={styles}
          busy={busy(task.id)}
          onTalk={talk}
          onStop={() => mutation.mutate({ taskId: task.id, action: "deny", note: "" })}
        />
      ))}

      <View style={styles.row}>
        <Button
          label={showFinished ? "Hide finished" : "Show finished"}
          styles={styles}
          onPress={() => setShowFinished(!showFinished)}
        />
        {query.data ? (
          <Text style={styles.muted}>All tasks: {usageText(query.data.totals)}</Text>
        ) : null}
      </View>
      {finished.map((task) => (
        <RunningRow
          key={task.id}
          task={task}
          styles={styles}
          busy={busy(task.id)}
          onTalk={talk}
          onStartAgain={task.phase === "closed" ? () => restart.mutate(task) : undefined}
        />
      ))}
    </ScrollView>
  );
}

export function useTaskCounts(): { waiting: number; running: number } {
  const list = useRpc(listTasks);
  const query = useQuery({
    queryKey: ["workflow", "tasks", false],
    queryFn: () => list({ includeFinished: false }),
    refetchInterval: 5000,
  });
  const tasks = query.data?.tasks ?? [];
  const waiting = tasks.filter((t) => t.wait).length;
  return { waiting, running: tasks.length - waiting };
}
