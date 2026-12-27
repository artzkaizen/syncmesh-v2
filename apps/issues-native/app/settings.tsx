import { useRouter } from "expo-router";
import { Chip, ListGroup } from "heroui-native";
import { Alert, ScrollView } from "react-native";
import { useQuery, useStatus } from "syncmesh/react";

import { Avatar } from "../src/people";
import { Caption, Section } from "../src/section";
import { leave, useMe } from "../src/session";
import { SERVER, api, client } from "../src/sync";

/** What is about this phone rather than about the workspace: who is working on it, and what it reaches. */
export default function SettingsScreen() {
  const { account, role } = useMe();
  const router = useRouter();
  const status = useStatus(client);
  const me = useQuery(api.members.list()).data.find((person) => person.id === account);

  const signOut = () =>
    Alert.alert("Sign out", "What was written here and not yet sent stays on this phone.", [
      { style: "cancel", text: "Cancel" },
      { onPress: () => void leave(), style: "destructive", text: "Sign out" },
    ]);

  return (
    <ScrollView
      contentContainerStyle={{ gap: 24, paddingBottom: 48, paddingHorizontal: 16, paddingTop: 8 }}
      contentInsetAdjustmentBehavior="automatic"
    >
      <Section title="Account">
        <ListGroup>
          <ListGroup.Item onPress={() => router.push("/identity")}>
            <ListGroup.ItemPrefix>
              {me === undefined ? null : <Avatar person={me} size={32} />}
            </ListGroup.ItemPrefix>
            <ListGroup.ItemContent>
              <ListGroup.ItemTitle>{me?.name ?? account}</ListGroup.ItemTitle>
              <ListGroup.ItemDescription>Switch user or role</ListGroup.ItemDescription>
            </ListGroup.ItemContent>
            <ListGroup.ItemSuffix>
              <Chip color="accent" size="sm" variant="soft">
                <Chip.Label>{role ?? "no role"}</Chip.Label>
              </Chip>
            </ListGroup.ItemSuffix>
          </ListGroup.Item>
          <Row onPress={signOut} title="Sign out" />
        </ListGroup>
      </Section>

      <Section title="Workspace">
        <ListGroup>
          <Row onPress={() => router.push("/people")} title="People" />
          <Row onPress={() => router.push("/workspace")} title="Teams, labels and projects" />
        </ListGroup>
      </Section>

      <Section title="Sync">
        <ListGroup>
          <Row description={status.message} title={status.state} />
          <Row description={SERVER} title="Server" />
          <Row
            description="The phones around this one, and what the server has not taken yet"
            onPress={() => router.push("/nearby")}
            title="Nearby"
          />
        </ListGroup>
        <Caption>
          Reading and writing go on without a server. This says what is waiting for one.
        </Caption>
      </Section>
    </ScrollView>
  );
}

const Row = ({
  title,
  description,
  onPress,
}: {
  readonly title: string;
  readonly description?: string;
  readonly onPress?: () => void;
}) => (
  <ListGroup.Item {...(onPress !== undefined && { onPress })}>
    <ListGroup.ItemContent>
      <ListGroup.ItemTitle>{title}</ListGroup.ItemTitle>
      {description === undefined ? null : (
        <ListGroup.ItemDescription>{description}</ListGroup.ItemDescription>
      )}
    </ListGroup.ItemContent>
  </ListGroup.Item>
);
