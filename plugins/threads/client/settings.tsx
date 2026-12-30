import { usePaseo, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text } from "react-native";
import { threadSettings, type ThreadSettings, type Work } from "../shared/contracts";

const WORKS: { work: Work; label: string; hint: string }[] = [
  { work: "item", label: "Work thread", hint: "One piece of work, from start to deploy." },
  { work: "parent", label: "Project thread", hint: "Owns a project and opens threads." },
  { work: "research", label: "Research", hint: "Research threads and research helpers." },
  { work: "worker", label: "Worker", hint: "One part of the work, in one repo." },
  { work: "build", label: "Build helper", hint: "One narrow change." },
  { work: "review", label: "Review helper", hint: "Looks for bugs and security problems." },
  { work: "check", label: "Check helper", hint: "Verifies, and does the close check." },
  { work: "fix", label: "Fix helper", hint: "Repairs a failed hook or a conflict before a push." },
];
const counts = ["1", "2", "3", "4", "6", "8"].map((n) => ({ label: n, value: n }));

export function ThreadSettingsScreen() {
  const paseo = usePaseo();
  const settings = useSettings(threadSettings);
  const profiles = useQuery({
    queryKey: ["thread-profiles"],
    queryFn: async () => (await paseo.config.get()).config.agentProfiles ?? [],
  });
  if (settings.status === "loading") return null;
  if (settings.status !== "ready") return <Text>{String(settings.error)}</Text>;
  const values = settings.values;
  const save = (next: ThreadSettings) => void settings.save(next, settings.revision);
  const known = (profiles.data ?? []).map(({ id, name }) => ({ label: name, value: id }));
  // A default can name a profile that this instance does not have.
  const options = (value: string) =>
    known.some((option) => option.value === value)
      ? known
      : [{ label: `${value} (not here, uses the fallback)`, value }, ...known];

  return (
    <>
      <SettingsSection title="Models">
        <SettingsCard>
          {WORKS.map(({ work, label, hint }) => (
            <SettingsSelect
              key={work}
              label={label}
              hint={hint}
              value={values.models[work]}
              options={options(values.models[work])}
              onValueChange={(value) =>
                save({ ...values, models: { ...values.models, [work]: value } })
              }
            />
          ))}
          <SettingsSelect
            label="Fallback"
            hint="Used when this instance does not have the model above."
            value={values.fallback}
            options={options(values.fallback)}
            onValueChange={(value) => save({ ...values, fallback: value })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Helpers at the same time">
        <SettingsCard>
          <SettingsSelect
            label="On the local model"
            hint="The model server answers one request at a time."
            value={String(values.localHelpers)}
            options={counts}
            onValueChange={(value) => save({ ...values, localHelpers: Number(value) })}
          />
          <SettingsSelect
            label="On paid models"
            value={String(values.paidHelpers)}
            options={counts}
            onValueChange={(value) => save({ ...values, paidHelpers: Number(value) })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="In the app">
        <SettingsCard>
          <SettingsSwitch
            label="Threads in the sidebar"
            hint="Shows the open threads under the Threads row."
            value={values.sidebarThreads}
            onValueChange={(value) => save({ ...values, sidebarThreads: value })}
          />
          <SettingsSwitch
            label="Question cards"
            hint="Off: a thread asks its questions in the chat. A card that is already open stays."
            value={values.questionCards}
            onValueChange={(value) => save({ ...values, questionCards: value })}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
