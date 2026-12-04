import React from 'react';
import { BackHandler, Platform } from 'react-native';
import { Clipboard, FileText, Image as Photo } from 'lucide-react-native';
import { Glyph, SheetFrame, SheetRow } from '@/ui/grammar';

type AttachmentPickerSheetProps = {
  visible: boolean;
  onClose: () => void;
  onPickDocument: () => void;
  onPickPhoto: () => void;
  onPickPasted?: () => void;
};

/** The composer's +: Photos, Files and (where the platform can) Paste from clipboard. */
export function AttachmentPickerSheet({
  visible,
  onClose,
  onPickDocument,
  onPickPhoto,
  onPickPasted,
}: AttachmentPickerSheetProps) {
  const pendingPick = React.useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => {
    if (!visible || Platform.OS !== 'android') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => back.remove();
  }, [visible, onClose]);
  const choose = (action: () => void) => {
    if (pendingPick.current) return;
    // iOS dismisses the sheet's native modal and any picker presented over it together.
    if (Platform.OS === 'ios') pendingPick.current = action;
    onClose();
    if (Platform.OS !== 'ios') action();
  };
  const onDismiss = () => {
    const pick = pendingPick.current;
    pendingPick.current = null;
    pick?.();
  };
  return (
    <SheetFrame open={visible} close={onClose} onDismiss={onDismiss} title="Attach" testID="attachment-picker-sheet">
      <SheetRow
        icon={<Glyph icon={Photo} />}
        label="Photos"
        detail="Choose up to 10"
        onPress={() => choose(onPickPhoto)}
        testID="attachment-picker-photo"
      />
      <SheetRow
        icon={<Glyph icon={FileText} />}
        label="Files"
        detail="Preserve original"
        onPress={() => choose(onPickDocument)}
        testID="attachment-picker-document"
      />
      {onPickPasted && (
        <SheetRow
          icon={<Glyph icon={Clipboard} />}
          label="Paste from clipboard"
          onPress={() => choose(onPickPasted)}
          testID="attachment-picker-paste"
        />
      )}
    </SheetFrame>
  );
}
