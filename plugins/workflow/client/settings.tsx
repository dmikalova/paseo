import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import {
  profileIds,
  workflowSettings,
  type Stage,
  type WorkflowSettings,
} from "../shared/contracts";

const stages: { stage: Stage; label: string; hint: string }[] = [
  { stage: "intake", label: "Intake", hint: "Picks the repo and the tier." },
  { stage: "plan", label: "Spec and plan", hint: "Feature and Project tiers." },
  { stage: "build", label: "Build", hint: "Writes and commits the code." },
  { stage: "review", label: "Review", hint: "Reviews the branch after the check passes." },
  { stage: "research", label: "Research", hint: "Research tier." },
  {
    stage: "conflicts",
    label: "Conflicts",
    hint: "Merges the default branch into a PR branch that GitHub cannot merge or push.",
  },
];

const profileOptions = profileIds.map((id) => ({ label: id, value: id }));
const attemptOptions = ["1", "2", "3", "4", "5"].map((n) => ({ label: n, value: n }));
// 0 is no limit, as in the lanes setting.
const laneOptions = [
  ...["1", "2", "3", "4"].map((n) => ({ label: n, value: n })),
  { label: "No limit", value: "0" },
];

export function WorkflowSettingsScreen() {
  const settings = useSettings(workflowSettings);
  if (settings.status === "loading") return null;
  if (settings.status !== "ready") return <Text>{String(settings.error)}</Text>;
  const values = settings.values;
  const save = (next: WorkflowSettings) => void settings.save(next, settings.revision);

  return (
    <>
      <SettingsSection title="Profiles">
        <SettingsCard>
          {stages.map(({ stage, label, hint }) => (
            <SettingsSelect
              key={stage}
              label={label}
              hint={hint}
              value={values.profiles[stage]}
              options={profileOptions}
              onValueChange={(value) =>
                save({ ...values, profiles: { ...values.profiles, [stage]: value } })
              }
            />
          ))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Limits">
        <SettingsCard>
          <SettingsSelect
            label="Attempts before the task waits for you"
            value={String(values.maxAttempts)}
            options={attemptOptions}
            onValueChange={(value) => save({ ...values, maxAttempts: Number(value) })}
          />
          <SettingsSelect
            label="Paid agents at once"
            hint="Claude and Antigravity agent turns. More wait in a queue."
            value={String(values.lanes.paid)}
            options={laneOptions}
            onValueChange={(value) =>
              save({ ...values, lanes: { ...values.lanes, paid: Number(value) } })
            }
          />
          <SettingsSelect
            label="Local agents at once"
            hint="Agent turns on the den model server. More wait in a queue."
            value={String(values.lanes.local)}
            options={laneOptions}
            onValueChange={(value) =>
              save({ ...values, lanes: { ...values.lanes, local: Number(value) } })
            }
          />
          <SettingsSelect
            label="Instance"
            hint="The Instance value of new Roadmap rows."
            value={values.instance}
            options={[
              { label: "personal", value: "personal" },
              { label: "work", value: "work" },
            ]}
            onValueChange={(value) =>
              save({ ...values, instance: value as WorkflowSettings["instance"] })
            }
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
