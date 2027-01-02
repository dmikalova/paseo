import {
  useComposers,
  usePaseo,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { search, sections, startWith, type Command } from "../shared/skills";

/** The button over the message box that opens the list of skills and commands. */
export function SkillsPill({ openPopover }: PluginComposerPillItemProps) {
  return (
    <ComposerPill
      icon="Sparkles"
      label="Skills"
      title="Skills and commands"
      onPress={() => openPopover(SkillPicker)}
    />
  );
}

function SkillPicker({ theme, layout, agentId, close }: PluginComposerPillPopoverProps) {
  const c = theme.colors;
  const paseo = usePaseo();
  const [composer] = useComposers({ agentId });
  const [query, setQuery] = useState("");
  const list = useQuery({
    queryKey: ["thread-commands", agentId],
    queryFn: async () => {
      const { commands, error } = await paseo.agents.ref(agentId).commands();
      if (error) throw new Error(error);
      return commands;
    },
  });
  const all = list.data ?? [];
  const found = search(all, query);
  const groups = query.trim() ? [{ title: "Best match first", commands: found }] : sections(all);

  const pick = async ({ name }: Command) => {
    if (!composer) return;
    const prompt = startWith(composer.prompt, name, all);
    composer.setPrompt(prompt);
    close();
    await composer.focus({ selection: { start: prompt.length, end: prompt.length } });
  };

  const note = list.error
    ? `The list did not load: ${list.error.message}`
    : list.isPending
      ? "Loading…"
      : found.length === 0
        ? "Nothing matches."
        : null;

  return (
    <View style={{ padding: 12, gap: 8, flexShrink: 1 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search names and descriptions"
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel="Search skills and commands"
        // A phone keyboard would cover the list that the user wants to read.
        autoFocus={!layout.compact}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={() => {
          if (query.trim() && found[0]) void pick(found[0]);
        }}
        style={{
          minHeight: 44,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 8,
          paddingHorizontal: 12,
          color: c.foreground,
          backgroundColor: c.surface0,
          // A smaller font makes iOS zoom the page.
          fontSize: 16,
        }}
      />
      {note ? <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{note}</Text> : null}
      <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled">
        {groups.map(({ title, commands }) => (
          <View key={title} style={{ paddingBottom: 12 }}>
            <Text
              accessibilityRole="header"
              style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600", padding: 8 }}
            >
              {title}
            </Text>
            {commands.map((command) => (
              <Pressable
                key={command.name}
                accessibilityRole="button"
                disabled={!composer}
                onPress={() => void pick(command)}
                style={({ pressed }) => ({
                  minHeight: 44,
                  justifyContent: "center",
                  gap: 2,
                  borderRadius: 8,
                  padding: 8,
                  backgroundColor: pressed ? c.surface2 : "transparent",
                })}
              >
                <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>
                  /{command.name}
                </Text>
                <Text numberOfLines={3} style={{ color: c.foregroundMuted, fontSize: 13 }}>
                  {command.description}
                </Text>
              </Pressable>
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}
