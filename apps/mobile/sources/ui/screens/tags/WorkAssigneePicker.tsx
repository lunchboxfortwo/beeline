import React from 'react';
import { Separator, YStack } from 'tamagui';
import { Check, Users } from 'lucide-react-native';
import type { RoomViewIdentity } from '@beeline/api-contract/phone';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import { Glyph, SheetRow } from '@/ui/grammar';

export function WorkAvatar({ person, size = 24 }: { person: RoomViewIdentity; size?: number }) {
  return (
    <IdentityMark
      kind={person.kind}
      seed={person.pubkey}
      name={person.name}
      face={person.face}
      avatarUrl={person.avatar}
      size={size}
    />
  );
}

/** Plain sheet rows: each person, then Unassigned last, with a check on the current choice. */
export function WorkAssigneePicker({
  people,
  selectedId,
  onPick,
}: {
  people: readonly RoomViewIdentity[];
  /** The current assignee's id; null when nobody is assigned, undefined when there is no current choice to mark. */
  selectedId?: string | null;
  onPick: (person: RoomViewIdentity | null) => void;
}) {
  const check = <Glyph icon={Check} size={16} accent />;
  const marked = selectedId !== undefined;
  return (
    <YStack role="radiogroup" aria-label="Assignee" testID="work-assignee-picker">
      {people.map((person) => (
        <React.Fragment key={person.pubkey}>
          <SheetRow
            icon={<WorkAvatar person={person} />}
            label={person.name}
            selected={marked ? selectedId === person.pubkey : undefined}
            right={selectedId === person.pubkey ? check : undefined}
            onPress={() => onPick(person)}
            testID={`work-assignee-${person.pubkey}`}
          />
          <Separator borderColor="stroke" />
        </React.Fragment>
      ))}
      <SheetRow
        icon={<Glyph icon={Users} />}
        label="Unassigned"
        selected={marked ? selectedId === null : undefined}
        right={selectedId === null ? check : undefined}
        onPress={() => onPick(null)}
        testID="work-assignee-none"
      />
    </YStack>
  );
}
