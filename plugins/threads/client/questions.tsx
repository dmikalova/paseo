import {
  useRpc,
  type PluginChatFooterItemProps,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { answerOf, marked, options, type Draft } from "../shared/answers";
import { answerRound, type Question, type RoundView } from "../shared/contracts";
import { THREADS_KEY, useThreads } from "./data";

type Theme = PluginHostProps["theme"];

// The chat unmounts a card that scrolls away, and two screens show the same card.
const drafts = new Map<string, Draft[]>();

function makeStyles({ colors: c }: Theme) {
  return {
    card: {
      borderWidth: 1,
      borderColor: c.accent,
      borderRadius: 8,
      padding: 12,
      gap: 16,
      backgroundColor: c.surface1,
    },
    question: { gap: 8 },
    title: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
    text: { color: c.foreground, fontSize: 14, flexShrink: 1 },
    muted: { color: c.foregroundMuted, fontSize: 13 },
    // A touch target needs 44 points.
    option: {
      minHeight: 44,
      justifyContent: "center" as const,
      gap: 2,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    chosen: { borderColor: c.accent, backgroundColor: c.surface2 },
    input: {
      minHeight: 44,
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      color: c.foreground,
      backgroundColor: c.surface0,
      // A smaller font makes iOS zoom the page.
      fontSize: 16,
    },
    send: {
      minHeight: 44,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      borderRadius: 8,
      paddingHorizontal: 16,
      backgroundColor: c.accent,
    },
    sendText: { color: c.accentForeground, fontSize: 15, fontWeight: "600" as const },
    disabled: { opacity: 0.5 },
  };
}

type Styles = ReturnType<typeof makeStyles>;

function QuestionFields(props: {
  styles: Styles;
  heading: string;
  question: Question;
  draft: Draft;
  onChange: (draft: Draft) => void;
}) {
  const { styles, heading, question, draft, onChange } = props;
  const chosen = marked(question, draft);
  return (
    <View style={styles.question}>
      <Text style={styles.title}>{heading}</Text>
      {question.body ? <Markdown>{question.body}</Markdown> : null}
      <View role="radiogroup" aria-label={question.title} style={styles.question}>
        {options(question).map((option) => (
          <Pressable
            key={option}
            role="radio"
            aria-checked={chosen === option}
            accessibilityLabel={option}
            onPress={() => onChange({ ...draft, pick: option })}
            style={[styles.option, chosen === option && styles.chosen]}
          >
            <Text style={styles.text}>{option}</Text>
            {option === question.recommended ? (
              <Text style={styles.muted}>
                {question.reason ? `Recommended: ${question.reason}` : "Recommended"}
              </Text>
            ) : null}
          </Pressable>
        ))}
      </View>
      <TextInput
        accessibilityLabel={`Your own answer to ${question.title}`}
        placeholder="Your own answer or a note"
        placeholderTextColor={styles.muted.color}
        value={draft.note ?? ""}
        onChangeText={(note) => onChange({ ...draft, note })}
        multiline
        numberOfLines={draft.note ? 3 : 1}
        style={styles.input}
      />
    </View>
  );
}

/** The open questions of one thread, with the recommendations already marked. */
export function QuestionCard(props: { theme: Theme; agentId: string; round: RoundView }) {
  const { theme, agentId, round } = props;
  const styles = makeStyles(theme);
  const [draft, setDraft] = useState(() => drafts.get(round.id) ?? []);
  const answer = useRpc(answerRound);
  const toast = useToast();
  const client = useQueryClient();
  const answers = round.questions.map((question, index) => answerOf(question, draft[index]));
  const mutation = useMutation({
    mutationFn: () => answer({ agentId, roundId: round.id, answers }),
    onSuccess: () => drafts.delete(round.id),
    onError: (error) => toast.error(error.message),
    onSettled: () => client.invalidateQueries({ queryKey: THREADS_KEY }),
  });
  const change = (index: number, next: Draft) => {
    const all = round.questions.map((_, at) => (at === index ? next : (draft[at] ?? {})));
    drafts.set(round.id, all);
    setDraft(all);
  };
  const accepts = answers.every((value) => value === null);
  const label = accepts
    ? round.questions.length === 1
      ? "Accept the recommendation"
      : `Accept all ${round.questions.length} recommendations`
    : "Send the answers";
  // The card stays until the next list, so a sent card must not send again.
  const disabled = mutation.isPending || mutation.isSuccess;
  return (
    <View style={styles.card}>
      {round.questions.map((question, index) => (
        <QuestionFields
          key={`${index} ${question.title}`}
          styles={styles}
          heading={
            round.questions.length === 1 ? question.title : `${index + 1}. ${question.title}`
          }
          question={question}
          draft={draft[index] ?? {}}
          onChange={(next) => change(index, next)}
        />
      ))}
      <Pressable
        role="button"
        accessibilityLabel={label}
        disabled={disabled}
        onPress={() => mutation.mutate()}
        style={[styles.send, disabled && styles.disabled]}
      >
        <Text style={styles.sendText}>{disabled ? "Sending…" : label}</Text>
      </Pressable>
      <Text style={styles.muted}>You can also answer in the chat. Then this card goes away.</Text>
    </View>
  );
}

/** Shows the card at the end of the chat of its thread. */
export function ChatQuestions({ theme, agentId }: PluginChatFooterItemProps) {
  const { threads } = useThreads();
  const round = threads.find((thread) => thread.agentId === agentId)?.round;
  return round ? (
    <QuestionCard key={round.id} theme={theme} agentId={agentId} round={round} />
  ) : null;
}
