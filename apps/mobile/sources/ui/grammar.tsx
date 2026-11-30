import React, { useEffect, useState } from 'react';
import {
    Button as TButton,
    Card,
    ListItem,
    ScrollView,
    Separator,
    Text,
    XStack,
    YStack,
    useTheme,
    useThemeName,
} from 'tamagui';
import { ArrowLeft, Check, ChevronRight, Copy as CopyIcon, CornerDownRight, Hash } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withTiming, type AnimatedProps, type AnimatedStyle } from 'react-native-reanimated';
import Svg, { Circle, G, Path } from 'react-native-svg';
import type { ColorValue, TextStyle, ViewProps, ViewStyle } from 'react-native';
import { QR_INK, QR_PAPER, SCRIM } from '@beeline/design-tokens';
import { bodyTypeface, monoTypeface, strongTypeface } from '@/utils/typefaces';
export { KeyboardBody, KeyboardChatBody, KeyboardChatControls, KeyboardChatFooter, OverlaySheet, SheetFrame, SheetRow, SheetScroll, type OverlaySheetProps } from './grammar-overlay';

/**
 * The one design grammar (build spec → "The grammar (one page)"). Six type
 * styles, ten colour tokens plus one scrim, eight spacing steps, four radii,
 * fixed control heights and one icon style. `packages/scripts/check-mobile-grammar.mjs`
 * fails CI on any value outside it.
 */

export { SCRIM };

/** Control heights: every control, the one primary action, the tab bar, a sheet row. */
export const HEIGHT = { control: 44, primary: 48, tabBar: 52, sheetRow: 56 } as const;

export type Variant = 'title' | 'listTitle' | 'heading' | 'body' | 'meta' | 'metaStrong' | 'code';
// Tamagui types only know its font tokens.
const REGULAR = bodyTypeface as any;
const SEMIBOLD = strongTypeface as any;
const MONO = monoTypeface as any;
/** Settings → You → Text size. GrammarProvider supplies it. */
export type TextSize = 'small' | 'medium' | 'large';
type TypeRole = { size: number; line: number; face: any };
const roles = (title: [number, number], listTitle: [number, number], heading: [number, number], body: [number, number], meta: [number, number], code: [number, number]): Record<Variant, TypeRole> => ({
    title: { size: title[0], line: title[1], face: SEMIBOLD },
    listTitle: { size: listTitle[0], line: listTitle[1], face: SEMIBOLD },
    heading: { size: heading[0], line: heading[1], face: SEMIBOLD },
    body: { size: body[0], line: body[1], face: REGULAR },
    meta: { size: meta[0], line: meta[1], face: REGULAR },
    metaStrong: { size: meta[0], line: meta[1], face: SEMIBOLD },
    code: { size: code[0], line: code[1], face: MONO },
});
/**
 * Size and line height of each type style at each Text size, tuned by hand
 * (not multiplied). `title` heads a page (the chat header, every pushed page,
 * every sheet); `listTitle` names a chat in a list.
 */
export const TYPE_PRESETS: Record<TextSize, Record<Variant, TypeRole>> = {
    small: roles([22, 29], [18, 24], [16, 23], [15, 22], [12, 18], [13, 19]),
    medium: roles([24, 31], [19, 25], [16, 23], [16, 23], [13, 19], [13, 19]),
    large: roles([26, 34], [21, 28], [19, 27], [19, 28], [15, 22], [15, 22]),
};
/** The type styles at Medium. */
export const TYPE_SCALE = TYPE_PRESETS.medium;

export const TextSizeContext = React.createContext<TextSize>('medium');
export function useTextSize(): TextSize {
    return React.useContext(TextSizeContext);
}

/** One type style at a Text size. */
export function typeStyle(v: Variant, textSize: TextSize) {
    const { size, line, face } = TYPE_PRESETS[textSize][v];
    return { fontSize: size, lineHeight: line, fontFamily: face };
}

/**
 * A style for a Tamagui Text. Its native renderer reads a bare-number
 * lineHeight as a multiple of fontSize (23 → 23 × 16 pt), so points go as px.
 */
export function points<S>(style: S): S {
    if (Array.isArray(style)) return style.map(points) as S;
    const line = (style as { lineHeight?: unknown } | null)?.lineHeight;
    return typeof line === 'number' ? { ...style, lineHeight: `${line}px` } : style;
}

export type Step = '0' | '0.5' | '1' | '2' | '3' | '4' | '5' | '6' | '8';
/**
 * Spacing steps in points at each Text size. Steps 0 to 2 stay fixed; 3 is
 * row padding and 4 the gutters.
 */
export const STEP_PRESETS: Record<TextSize, Record<Step, number>> = {
    small: { '0': 0, '0.5': 2, '1': 4, '2': 8, '3': 8, '4': 12, '5': 16, '6': 20, '8': 24 },
    medium: { '0': 0, '0.5': 2, '1': 4, '2': 8, '3': 12, '4': 16, '5': 20, '6': 24, '8': 32 },
    large: { '0': 0, '0.5': 2, '1': 4, '2': 8, '3': 16, '4': 20, '5': 24, '6': 28, '8': 36 },
};
/** Spacing steps in points at Medium. */
export const STEP = STEP_PRESETS.medium;
/**
 * Spacing that follows Text size. Text rows (chat list, transcript, settings
 * rows) space themselves with `step('3')` so their gaps follow their type.
 */
export function useStep(): (s: Step) => number {
    const size = useTextSize();
    return React.useCallback((s: Step) => STEP_PRESETS[size][s], [size]);
}

const NO_FONT_PADDING: TextStyle = { includeFontPadding: false };
type TextProps = React.ComponentProps<typeof Text>;
/** The whole type scale. Nothing else may set a font, size or weight. */
export function T({ v = 'body', regular = false, style: styleProp, children, ...rest }: { v?: Variant; regular?: boolean; children?: React.ReactNode } & Omit<TextProps, 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight'>) {
    const type = points({ ...typeStyle(v, useTextSize()), ...(regular ? { fontFamily: REGULAR } : null) });
    // Android's default font padding inflates Space Grotesk's winAscent headroom above glyphs;
    // keep it off on native (iOS ignores includeFontPadding; verified clipping-free on Android
    // across accents, combining marks, descenders, emoji fallback, and Large text) while
    // leaving web DOM style props untouched.
    const nativeStyle = typeof document === 'undefined'
        ? (styleProp ? [NO_FONT_PADDING, styleProp] : NO_FONT_PADDING)
        : styleProp;
    return <Text {...type} fontWeight="400" flexShrink={1} color="ink" {...rest} {...(nativeStyle ? { style: nativeStyle as any } : null)}>{children}</Text>;
}

/** A name in its owner's identity hue: `tint.light` on light themes, `tint.dark` on dark ones. */
export function TintedName({ tint, children, ...rest }: {
    tint: { light: string; dark: string }; children?: React.ReactNode;
} & Omit<TextProps, 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight' | 'color'>) {
    const dark = useThemeName().startsWith('dark');
    return <T v="metaStrong" color={(dark ? tint.dark : tint.light) as any} {...rest}>{children}</T>;
}

/** Body or meta copy in ink, secondary or brass. */
export function Copy({ children, quiet = false, small = false, strong = false, accent = false, ...rest }: {
    children?: React.ReactNode; quiet?: boolean; small?: boolean; strong?: boolean; accent?: boolean;
} & Omit<TextProps, 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight'>) {
    const v: Variant = small ? (strong ? 'metaStrong' : 'meta') : strong ? 'heading' : 'body';
    return <T v={v} color={accent ? 'needsYou' : quiet ? 'secondary' : 'ink'} {...rest}>{children}</T>;
}

/**
 * Space Grotesk's hhea metrics (ascent 984, descent -292, xHeight 489 on 1000 UPM)
 * place a line box's geometric midpoint at cap-height center, which sits
 * `101.5 / 1000` em above the lowercase x-height and hyphen midline.
 */
const SPACE_GROTESK_X_MID_RATIO = (984 - 292 - 489) / 2000;

/**
 * Downward optical offset (in points) from a Space Grotesk line box's geometric
 * midpoint (`lineHeight / 2`) to its lowercase x-height midline, rounded to
 * quarter-points.
 */
export function opticalCenterOffset(v: Variant, textSize: TextSize): number {
    return Math.round(TYPE_PRESETS[textSize][v].size * SPACE_GROTESK_X_MID_RATIO * 4) / 4;
}

/**
 * The thread glyph (↳) in a 24×24 viewBox. By default its horizontal arrow shaft
 * and arrowhead tip sit at y = 12 (box center) for standalone icon containers;
 * when paired with an inline label (`alignTo` on `Glyph`/`Inked`), `offsetY`
 * shifts the shaft downward in points so it points straight at Space Grotesk's
 * lowercase x-height midline without clipping the 24-unit viewBox.
 */
export function ThreadGlyph({ size = 16, color = 'currentColor', strokeWidth = 1.7, offsetY = 0, testID }: {
    size?: number; color?: ColorValue; strokeWidth?: number; offsetY?: number; testID?: string;
}) {
    const maxShift = Math.max(0, 24 - 17 - strokeWidth / 2 - 0.35);
    const dy = offsetY > 0 ? Math.min(maxShift, Math.round((offsetY / size) * 24 * 100) / 100) : 0;
    const shaftY = Math.round((12 + dy) * 100) / 100;
    const stemStartY = Math.round((1.5 + dy) * 100) / 100;
    const headTopY = Math.round((7 + dy) * 100) / 100;
    const headBottomY = Math.round((17 + dy) * 100) / 100;
    return (
        <Svg width={size} height={size} viewBox="0 0 24 24" testID={testID}>
            <Path d={`M15 ${headTopY}L20 ${shaftY}L15 ${headBottomY}`} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
            <Path d={`M4 ${stemStartY}v6.5a4 4 0 0 0 4 4h12`} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
        </Svg>
    );
}

/** True when an icon prop is Lucide's CornerDownRight (guards partial test mocks that omit it). */
function isThreadIcon(icon: unknown): boolean {
    try {
        return icon === CornerDownRight;
    } catch {
        return false;
    }
}

type IconComponent = React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
/** Icons: lucide outline at 16 or 20, 1.7 stroke, secondary; brass when it means you. */
export function Glyph({ icon: Icon, size = 20, accent = false, color, strong = false, alignTo }: { icon: IconComponent; size?: 14 | 16 | 18 | 20; accent?: boolean; color?: 'ink' | 'primaryInk' | 'removed'; strong?: boolean; alignTo?: Variant }) {
    const textSize = useTextSize();
    const t = useTheme() as Record<string, { val: string } | undefined>;
    const ink = color ? t[color]?.val : accent ? t.needsYou?.val : t.secondary?.val;
    const strokeWidth = strong ? 2.3 : 1.7;
    if (isThreadIcon(Icon)) return <ThreadGlyph size={size} color={ink} strokeWidth={strokeWidth} offsetY={alignTo ? opticalCenterOffset(alignTo, textSize) : 0} />;
    return <Icon size={size} color={ink} strokeWidth={strokeWidth} />;
}

export type ButtonKind = 'primary' | 'secondary' | 'icon' | 'quiet' | 'destructive' | 'accent';
type ButtonProps = React.ComponentProps<typeof TButton>;
/**
 * Buttons: primary (one per view, 48), secondary (bordered), icon (round 44),
 * quiet (no frame), destructive (removed ink), accent (brass frame).
 */
export function Btn({ kind = 'secondary', label, children, disabled, viewerInset = false, ...rest }: {
    kind?: ButtonKind; label: string; children?: React.ReactNode;
    /** The 42 px inner face inside the historical viewer's 44 px bordered pill. */
    viewerInset?: boolean;
} & Omit<ButtonProps, 'children' | 'aria-label'>) {
    const shape: Partial<ButtonProps> =
        kind === 'primary' ? { theme: 'button' as any, minHeight: HEIGHT.primary, borderRadius: 'house' }
            : kind === 'icon' ? { size: 'sm' as any, circular: true, minWidth: HEIGHT.control, minHeight: HEIGHT.control, backgroundColor: 'transparent', borderWidth: 0 }
                : kind === 'quiet' ? { size: 'sm' as any, minHeight: HEIGHT.control, borderRadius: 'house', backgroundColor: 'transparent', borderWidth: 0 }
                    : kind === 'destructive' ? { minHeight: HEIGHT.control, borderRadius: 'house', borderWidth: 1, borderColor: 'removed', backgroundColor: 'canvas' }
                        : kind === 'accent' ? { size: 'sm' as any, minHeight: HEIGHT.control, borderRadius: 'house', borderWidth: 1, borderColor: 'needsYou' }
                            : { minHeight: HEIGHT.control, borderRadius: 'house', borderWidth: 1, borderColor: 'strongStroke' };
    const content = typeof children === 'string'
        ? <T v="heading" color={kind === 'primary' ? 'primaryInk' : kind === 'destructive' ? 'removed' : 'ink'}>{children}</T>
        : children;
    return (
        <TButton
            fontFamily={SEMIBOLD}
            fontWeight="400"
            aria-label={label}
            accessibilityLabel={label}
            disabled={disabled}
            opacity={disabled ? 0.5 : 1}
            {...shape}
            {...(viewerInset ? { minHeight: HEIGHT.control - 2 } : null)}
            {...rest}
        >
            {content}
        </TButton>
    );
}

/** A section label over a card of rows. */
export function Section({ title, children, note, testID }: { title: string; children: React.ReactNode; note?: string; testID?: string }) {
    const step = useStep();
    return (
        <YStack gap={step('2')} testID={testID}>
            <XStack gap={step('2')} alignItems="baseline" justifyContent="space-between" flexWrap="wrap">
                <T v="metaStrong" color="secondary">{title}</T>
                {note ? <Copy small quiet>{note}</Copy> : null}
            </XStack>
            <Card backgroundColor="raised" borderWidth={1} borderColor="stroke" borderRadius="house" paddingHorizontal={step('3')} paddingVertical={step('1')}>{children}</Card>
        </YStack>
    );
}

/** Label, value or second line, chevron if it opens. */
export function Row({ label, value, detail, detailTone, icon, leading, onPress, last, right, testID, tone }: {
    label: string; value?: string; detail?: string; detailTone?: 'removed'; icon?: IconComponent; leading?: React.ReactNode;
    onPress?: () => void; last?: boolean; right?: React.ReactNode; testID?: string; tone?: 'removed';
}) {
    const step = useStep();
    const line = typeStyle(tone ? 'heading' : 'body', useTextSize()).lineHeight;
    const body = (
        <XStack gap={step('3')} alignItems={right && !onPress ? 'center' : 'flex-start'} paddingVertical={step('3')} flexGrow={1} flexShrink={1} minWidth={0}>
            {leading}
            {icon ? <YStack height={line} justifyContent="center"><Glyph icon={icon} size={18} alignTo={isThreadIcon(icon) ? (tone ? 'heading' : 'body') : undefined} /></YStack> : null}
            <YStack flex={1} minWidth={0} gap={step('1')}>
                {tone ? <T v="heading" color={tone}>{label}</T> : <Copy>{label}</Copy>}
                {detail ? (detailTone ? <T v="meta" color={detailTone}>{detail}</T> : <Copy small quiet>{detail}</Copy>) : null}
            </YStack>
            {value ? <YStack maxWidth="50%"><Copy quiet>{value}</Copy></YStack> : null}
            {right}
            {onPress ? <YStack height={line} justifyContent="center"><Glyph icon={ChevronRight} size={16} /></YStack> : null}
        </XStack>
    );
    return (
        <>
            {onPress
                ? <ListItem padding="0" minHeight={HEIGHT.control} backgroundColor="raised" onPress={onPress} aria-label={label} accessibilityRole="button" testID={testID}>{body}</ListItem>
                : <YStack testID={testID}>{body}</YStack>}
            {last ? null : <Separator borderColor="stroke" />}
        </>
    );
}

/**
 * The header of a place (a chat, its info, a pushed page): Back, an optional
 * mark, an optional eyebrow above the title, the title with an optional quiet
 * line under it, then actions. A chat and every page it opens share this frame,
 * so entering one never shifts the title. Takes the device's top inset on phones.
 */
export function PlaceHeader({ title, eyebrow, back, backLabel = 'Back', backTestID, mark, meta, right, safeTop = true, desktop = false, testID }: {
    title: React.ReactNode; eyebrow?: React.ReactNode; back?: () => void; backLabel?: string; backTestID?: string; mark?: React.ReactNode; meta?: React.ReactNode;
    right?: React.ReactNode; safeTop?: boolean; desktop?: boolean; testID?: string;
}) {
    const step = useStep();
    const eyebrowNode = typeof eyebrow === 'string' ? <Copy small quiet numberOfLines={1}>{eyebrow}</Copy> : eyebrow;
    if (desktop) {
        return (
            <YStack backgroundColor="canvas">
                <XStack height={HEIGHT.tabBar} paddingHorizontal="4" paddingVertical="0" gap="2" alignItems="center" testID={testID}>
                    {back ? <Btn kind="icon" label={backLabel} onPress={back} testID={backTestID}><Glyph icon={ArrowLeft} /></Btn> : null}
                    <XStack flex={1} minWidth={0} gap="3" alignItems="center">
                        {mark}
                        <YStack flex={1} minWidth={0}>
                            {eyebrowNode}
                            {typeof title === 'string' ? <T v="listTitle" numberOfLines={1}>{title}</T> : title}
                            {meta}
                        </YStack>
                    </XStack>
                    {right}
                </XStack>
                <Separator borderColor="stroke" />
            </YStack>
        );
    }
    return (
        <YStack backgroundColor="canvas">
            {safeTop ? <SafeTop /> : null}
            <XStack paddingHorizontal={step('3')} paddingTop={step('3')} paddingBottom={step('2')} gap={step('2')} alignItems="center" testID={testID}>
                {back ? <Btn kind="icon" label={backLabel} onPress={back} testID={backTestID}><Glyph icon={ArrowLeft} /></Btn> : null}
                <XStack flex={1} minWidth={0} gap={step('3')} alignItems="center">
                    {mark}
                    <YStack flex={1} minWidth={0}>
                        {eyebrowNode}
                        {typeof title === 'string' ? <T v="title">{title}</T> : title}
                        {meta}
                    </YStack>
                </XStack>
                {right}
            </XStack>
        </YStack>
    );
}

/** Back and title on pushed pages (phone); desktop panels close with the same control. */
export function ScreenHeader({ title, eyebrow, meta, back, right, backLabel = 'Back', backTestID, safeTop = false, testID }: {
    title: string; eyebrow?: React.ReactNode; meta?: React.ReactNode; back?: () => void; right?: React.ReactNode; backLabel?: string; backTestID?: string; safeTop?: boolean; testID?: string;
}) {
    return (
        <>
            <PlaceHeader title={title} eyebrow={eyebrow} meta={meta} back={back} right={right} backLabel={backLabel} backTestID={backTestID} safeTop={safeTop} testID={testID} />
            <Separator borderColor="stroke" />
        </>
    );
}

/** A pushed page: header (or a place's own `header`), then a scrolling column of sections. */
export function Screen({ title, eyebrow, meta, back, backLabel, children, testID, headerTestID, scrollTestID, right, header }: {
    title: string; eyebrow?: React.ReactNode; meta?: React.ReactNode; back?: () => void; backLabel?: string; children: React.ReactNode;
    testID?: string; headerTestID?: string; scrollTestID?: string; right?: React.ReactNode; header?: React.ReactNode;
}) {
    const step = useStep();
    return (
        <YStack flex={1} minHeight={0} backgroundColor="canvas" testID={testID}>
            {header ?? <ScreenHeader title={title} eyebrow={eyebrow} meta={meta} back={back} backLabel={backLabel} right={right} safeTop testID={headerTestID} />}
            {/* The column grows to the page's height so a page loader centres in it; wide windows read it at the Settings width. */}
            <ScrollView flex={1} minHeight={0} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1 }} testID={scrollTestID}>
                <YStack flexGrow={1} padding={step('4')} gap={step('5')} paddingBottom={step('8')}
                    width="100%" maxWidth={720} alignSelf="center">{children}</YStack>
            </ScrollView>
        </YStack>
    );
}

/** A chat's mark: the chat glyph on its own plate (a chat has no picture of its own). */
export function ChatMark({ size = 36 }: { size?: 36 | 28 }) {
    return (
        <YStack width={size} height={size} borderRadius="sm" backgroundColor="highlight" alignItems="center" justifyContent="center" testID="chat-mark">
            <Glyph icon={Hash} size={size === 36 ? 20 : 16} />
        </YStack>
    );
}

/** A chat's name in a title style, its leading # in brass. */
export function ChatName({ name, v = 'title', numberOfLines, testID }: { name: string; v?: 'title' | 'listTitle'; numberOfLines?: number; testID?: string }) {
    const hash = name.startsWith('#');
    return (
        <T v={v} numberOfLines={numberOfLines} testID={testID}>
            {hash ? <T v={v} color="needsYou">#</T> : null}
            {hash ? name.slice(1) : name}
        </T>
    );
}

/** A nested list level: 16 a level at Medium, at any depth, following Text size. */
export function Indent({ depth, children }: { depth: number; children: React.ReactNode }) {
    const step = useStep();
    return <YStack width="100%" paddingLeft={Math.max(0, depth) * step('4')}>{children}</YStack>;
}

const CODE_CHAR_ADVANCE = 0.6;
const MAX_CODE_INDENT_CHARS = 12;
const CODE_HANGING_INDENT_CHARS = 2;

/** Current line height of the `code` type role in points. */
export function useCodeLineHeight(): number {
    return TYPE_PRESETS[useTextSize()].code.line;
}

/**
 * Compute the first-line character budget for a native wrapped `CodeLineSlot`
 * so continuation rows can break cleanly with a +2 ch hanging indent.
 */
export function codeSlotColumns(
    slotWidth: number,
    indent: number,
    textSize: TextSize,
    fontScale = 1,
): number {
    const step = STEP_PRESETS[textSize];
    const ch = TYPE_PRESETS[textSize].code.size * CODE_CHAR_ADVANCE * Math.max(1, fontScale);
    const clamped = Math.max(0, Math.min(MAX_CODE_INDENT_CHARS, indent));
    const available = slotWidth - step['2'] * 2 - Math.round(clamped * ch);
    return Math.max(12, Math.floor(available / ch) - 1);
}

/**
 * Code/diff text cell inside a guttered code well: applies normalized leading
 * indentation and a +2 ch hanging continuation indent on both web (CSS
 * `text-indent: -2ch`) and native (`wrappedRows` with row 0 at `indent` and
 * rows 1..N at `indent + 2 ch`) so wrapped tails never collide under line numbers.
 */
export function CodeLineSlot({
    indent = 0,
    wrap = true,
    fontScale = 1,
    wrappedRows,
    children,
}: {
    indent?: number;
    wrap?: boolean;
    fontScale?: number;
    wrappedRows?: readonly React.ReactNode[];
    children?: React.ReactNode;
}) {
    const textSize = useTextSize();
    const step = useStep();
    const clamped = Math.max(0, Math.min(MAX_CODE_INDENT_CHARS, indent));
    const ch = Math.round(TYPE_PRESETS[textSize].code.size * CODE_CHAR_ADVANCE * Math.max(1, fontScale) * 10) / 10;
    if (typeof document !== 'undefined') {
        const basePad = step('2');
        const webStyle = wrap
            ? {
                  paddingLeft: `calc(${basePad}px + ${clamped + CODE_HANGING_INDENT_CHARS}ch)`,
                  textIndent: `-${CODE_HANGING_INDENT_CHARS}ch`,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
              }
            : {
                  paddingLeft: `calc(${basePad}px + ${clamped}ch)`,
                  whiteSpace: 'pre',
              };
        return (
            <YStack flex={wrap ? 1 : undefined} minWidth={0} paddingRight="2" style={webStyle as any}>
                {children}
            </YStack>
        );
    }
    const basePad = step('2');
    const firstPadLeft = basePad + Math.round(clamped * ch);
    const continuationPadLeft = basePad + Math.round((clamped + CODE_HANGING_INDENT_CHARS) * ch);
    if (wrap && wrappedRows && wrappedRows.length > 0) {
        return (
            <YStack flex={1} minWidth={0} paddingRight="2" testID="code-line-wrapped">
                {wrappedRows.map((rowNode, rowIndex) => (
                    <YStack
                        key={rowIndex}
                        paddingLeft={rowIndex === 0 ? firstPadLeft : continuationPadLeft}
                        testID={rowIndex === 0 ? 'code-line-row-first' : `code-line-row-cont-${rowIndex}`}
                    >
                        {rowNode}
                    </YStack>
                ))}
            </YStack>
        );
    }
    return (
        <YStack flex={wrap ? 1 : undefined} minWidth={0} paddingRight="2" paddingLeft={firstPadLeft}>
            {children}
        </YStack>
    );
}

/** One copyable line (a link, a command, a join line): the whole row copies it. */
export function CopyLine({ line, label, onCopy }: { line: string; label: string; onCopy: (line: string) => void | Promise<void> }) {
    const [copied, setCopied] = useState(false);
    return (
        <ListItem padding="3" gap="2" borderRadius="md" borderWidth={1} borderColor="strongStroke" backgroundColor="canvas" aria-label={label} accessibilityRole="button" onPress={async () => { await onCopy(line); setCopied(true); }}>
            <YStack flex={1} minWidth={0}><T v="code">{line}</T></YStack>
            <Glyph icon={copied ? Check : CopyIcon} size={16} accent={copied} />
            <T v="metaStrong" color={copied ? 'needsYou' : 'secondary'}>{copied ? 'Copied' : 'Copy'}</T>
        </ListItem>
    );
}

/** A brass count (Tags). */
export function CountPill({ n }: { n: number }) {
    return (
        <YStack minWidth={24} height={24} paddingHorizontal="2" borderRadius="full" backgroundColor="needsYou" alignItems="center" justifyContent="center" testID="count-pill">
            <T v="metaStrong" color="canvas">{n}</T>
        </YStack>
    );
}

/**
 * The one size of every state mark in a row's right column: thread status, needs you, unread.
 * Marks share the `needsYou` colour; each is drawn in a 20-unit box around a ring of r 8.2.
 */
export const MARK = 18;

/** Needs you: an @ fitted to the state ring (Lucide's at-sign scaled onto r 8.2), the Tasks tab's sign. */
export function AtMark({ size = MARK }: { size?: number }) {
    const ink = useTheme().needsYou?.val as string;
    return (
        <Svg width={size} height={size} viewBox="0 0 20 20" accessibilityLabel="needs you">
            <G transform="translate(10 10) scale(0.82) translate(-12 -12)">
                <Circle cx={12} cy={12} r={4} fill="none" stroke={ink} strokeWidth={2.4} />
                <Path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0 -5.46 8.91" fill="none" stroke={ink} strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
            </G>
        </Svg>
    );
}

const SPINNER_SIZE = { small: 16, large: 32 } as const;
/**
 * The one ring spinner: working right now and every loading state. A track ring and a quarter
 * arc that turns; held still under reduced motion. The Beeline mark is never a loader.
 * Colour overrides are only for spinners inside controls, matching the control’s text colour.
 */
export function Spinner({ size = 'small', color = 'needsYou', testID, accessibilityLabel = 'Loading' }: {
    size?: keyof typeof SPINNER_SIZE | number; color?: ColorToken; testID?: string; accessibilityLabel?: string;
}) {
    const ink = (useTheme() as Record<string, { val: string } | undefined>)[color]?.val as string;
    const reduced = useReducedMotion();
    const turn = useSharedValue(0);
    useEffect(() => {
        if (reduced) return;
        turn.value = withRepeat(withTiming(360, { duration: 900, easing: Easing.linear }), -1, false);
    }, [reduced, turn]);
    const motion = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
    const px = typeof size === 'number' ? size : SPINNER_SIZE[size];
    return (
        <YStack width={px} height={px} accessibilityRole="progressbar" aria-label={accessibilityLabel} testID={testID}>
            <Motion motion={motion}>
                <Svg width={px} height={px} viewBox="0 0 20 20">
                    <Circle cx={10} cy={10} r={8.2} fill="none" stroke={ink} strokeOpacity={0.7} strokeWidth={1.7} />
                    <Path d="M10 1.8A8.2 8.2 0 0 1 18.2 10" fill="none" stroke={ink} strokeWidth={2.2} strokeLinecap="round" />
                </Svg>
            </Motion>
        </YStack>
    );
}

/** A chat's right-column mark: needs you (an approval, a question or an @mention) is the @; unread is a dot. */
export function StatusMark({ unread, tagged }: { unread: boolean; tagged: boolean }) {
    if (!unread && !tagged) return null;
    return (
        <YStack width={MARK} height={MARK} alignItems="center" justifyContent="center" aria-label={tagged ? 'Needs you' : 'Unread'} testID="status-mark">
            {tagged ? <AtMark /> : <YStack width={8} height={8} borderRadius="full" backgroundColor="needsYou" />}
        </YStack>
    );
}


/**
 * Device safe-area spacers: the only place a screen takes an inset that is not a grammar step.
 * A bar with its own fill passes it, so the status-bar strip continues the bar: `<SafeTop fill="raised" />`.
 */
export function SafeTop({ fill = 'canvas' }: { fill?: ColorToken }) {
    const insets = useSafeAreaInsets();
    return <YStack height={insets.top} backgroundColor={fill} />;
}
export function SafeBottom() {
    const insets = useSafeAreaInsets();
    return <YStack height={insets.bottom} backgroundColor="canvas" />;
}

/** What motion may change: opacity, transforms and the size it animates through. */
export type MotionStyle = AnimatedStyle<Pick<ViewStyle, 'opacity' | 'transform' | 'width' | 'height' | 'maxHeight'>>;
type MotionProps = Pick<AnimatedProps<ViewProps>, 'entering' | 'exiting' | 'layout' | 'pointerEvents' | 'testID' | 'onLayout' | 'children'>;
/**
 * The one animated surface. Motion values come from Reanimated; layout stays in
 * the Tamagui stacks it wraps. `fill` takes the parent's space, `overlay` lies
 * over it, `row` lays children out across, and `shrink` lets it fit a bounded frame.
 */
export function Motion({ motion, fill = false, overlay = false, row = false, shrink = false, ...rest }: MotionProps & {
    motion?: MotionStyle | MotionStyle[]; fill?: boolean; overlay?: boolean; row?: boolean; shrink?: boolean;
}) {
    const frame: ViewStyle = {
        ...(fill ? { flex: 1, minHeight: 0 } : null),
        ...(overlay ? { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } : null),
        ...(row ? { flexDirection: 'row', alignItems: 'center' } : null),
        ...(shrink ? { flexShrink: 1, minHeight: 0 } : null),
    };
    return <Animated.View {...rest} style={[frame, ...(Array.isArray(motion) ? motion : [motion])]} />;
}

/** Takes the device's left and right safe-area insets (landscape notches). */
export function SafeSides({ children }: { children: React.ReactNode }) {
    const insets = useSafeAreaInsets();
    return <YStack flex={1} paddingLeft={insets.left} paddingRight={insets.right}>{children}</YStack>;
}

/**
 * Third-party views that only take a style object (markdown renderers, images,
 * WebView) get it from a named component below; `useTypeStyle` is one type
 * style in one colour token as a plain, memoised TextStyle for them.
 */
export type ColorToken = 'canvas' | 'raised' | 'highlight' | 'stroke' | 'strongStroke' | 'ink' | 'secondary'
    | 'needsYou' | 'added' | 'removed'
    | 'diffAddedInk' | 'diffAddedWash' | 'diffAddedGutter' | 'diffAddedIntra'
    | 'diffRemovedInk' | 'diffRemovedWash' | 'diffRemovedGutter' | 'diffRemovedIntra'
    | 'codeWell' | 'codeGutter' | 'codeGutterInk' | 'codeFocusWash' | 'codeFocusBar'
    | 'syntaxStructure' | 'syntaxName' | 'syntaxValue'
    | 'primaryFill' | 'primaryInk' | 'attachmentBadgeFill' | 'attachmentBadgeInk' | 'transparent';
function useTypeStyle(v: Variant, color: ColorToken = 'ink'): import('react-native').TextStyle {
    const textSize = useTextSize();
    const ink = (useTheme() as Record<string, { val: string } | undefined>)[color]?.val;
    return React.useMemo(() => ({ ...typeStyle(v, textSize), fontWeight: '400' as const, color: ink }), [v, textSize, ink]);
}

/**
 * A drawn glyph (react-native-svg, ActivityIndicator, a third-party icon) that
 * takes its ink as a colour string: draws `glyph` with the theme value of the
 * `color` token. `<Inked color="secondary" glyph={ChevronGlyph} size={14} />`.
 */
export function Inked<P extends { color?: ColorValue }>({ color, glyph: Glyph, alignTo, ...rest }: { color: ColorToken; glyph: React.ComponentType<P>; alignTo?: Variant } & Omit<P, 'color'>) {
    const textSize = useTextSize();
    const ink = (useTheme() as Record<string, { val: string } | undefined>)[color]?.val;
    if (isThreadIcon(Glyph)) {
        const { size, strokeWidth, testID } = rest as { size?: number; strokeWidth?: number; testID?: string };
        return <ThreadGlyph size={size} strokeWidth={strokeWidth} offsetY={alignTo ? opticalCenterOffset(alignTo, textSize) : 0} testID={testID} color={ink} />;
    }
    return <Glyph {...(rest as unknown as P)} color={ink} />;
}

/**
 * Motion as an in-window layer: `overlay`, stacked above its siblings. For a
 * modal drawn inside the current screen (Android Room sheets) whose exit must
 * animate on the layer itself.
 */
export function MotionLayer({ motion, ...rest }: MotionProps & { motion?: MotionStyle | MotionStyle[] }) {
    return <Animated.View {...rest} style={[{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 1000 }, ...(Array.isArray(motion) ? motion : [motion])]} />;
}

/**
 * A third-party view that only takes a style object (WebView, expo-image)
 * filling its frame on one colour token: `<FillView view={Image} source={…} backgroundColor="canvas" />`.
 */
export function FillView<P extends { style?: unknown }>({ view: View, backgroundColor = 'transparent', ...rest }: { view: React.ComponentType<P>; backgroundColor?: ColorToken } & Omit<P, 'style'>) {
    const ground = (useTheme() as Record<string, { val: string } | undefined>)[backgroundColor]?.val;
    const style = React.useMemo(() => ({ width: '100%', height: '100%', backgroundColor: ground }), [ground]);
    return <View {...(rest as unknown as P)} style={style} />;
}

/**
 * Web only: an iframe filling its frame with no border. `src` for a document
 * that paints its own page; `srcDoc` + `sandbox` for an author's markup, which
 * reads on `paper` (a white page, as a browser tab would draw it).
 */
export function DocumentFrame({ src, srcDoc, sandbox, title, testID, paper = false }: {
    src?: string; srcDoc?: string; sandbox?: string; title: string; testID?: string; paper?: boolean;
}) {
    return React.createElement('iframe', {
        src, srcDoc, sandbox, title, 'data-testid': testID,
        style: { border: 'none', width: '100%', height: '100%', ...(paper ? { backgroundColor: QR_PAPER } : null) },
    });
}

/**
 * A text renderer that takes its body as a `textStyle` object (MonoMarkdown):
 * draws `view` with one type style in one colour token.
 * `<TypedView view={MonoMarkdown} v="body" markdown={text} document />`.
 */
export function TypedView<P extends { textStyle: import('react-native').TextStyle }>({ view: View, v = 'body', color = 'ink', ...rest }: {
    view: React.ComponentType<P>; v?: Variant; color?: ColorToken;
} & Omit<P, 'textStyle'>) {
    const textStyle = useTypeStyle(v, color);
    return <View {...(rest as unknown as P)} textStyle={textStyle} />;
}

/**
 * A pass-through list wrapper whose caller hands it a content-container layout
 * (RoomSendList forwarding a FlatList API): draws `list` with `container` as its
 * contentContainerStyle and forwards the ref.
 * `<ContainedList list={FlatList} container={[a, b]} ref={ref} data={…} … />`.
 */
type ContainedListProps<P> = { list: React.ComponentType<P>; container: unknown } & Omit<P, 'contentContainerStyle'>;
export const ContainedList = React.forwardRef(function ContainedList<P extends { contentContainerStyle?: unknown }>(
    { list: List, container, ...rest }: ContainedListProps<P>,
    ref: React.Ref<unknown>,
) {
    return <List {...(rest as unknown as P)} ref={ref} contentContainerStyle={container} />;
}) as <P extends { contentContainerStyle?: unknown }>(props: ContainedListProps<P> & { ref?: React.Ref<any> }) => React.ReactElement | null;

/**
 * A list (FlatList, or a wrapper that forwards its props) with its content
 * padded on the grammar's steps: `x`/`y` pad the content; `top` replaces the
 * top pad with a measured inset in points (an inverted transcript's visual
 * tail); `emptyGrow` lets an empty list's content fill it through the
 * wrapper's `emptyContentContainerStyle`. `headAligned` aligns a short inverted
 * thread's oldest block with the top of its viewport. `<ListPad list={FlatList} x="4" … />`.
 */
export function ListPad<P extends object>({ list: List, x = '0', y = '0', top, emptyGrow = false, headAligned = false, ...rest }: {
    list: React.ComponentType<P>; x?: Step; y?: Step; top?: number; emptyGrow?: boolean; headAligned?: boolean;
} & Omit<P, 'contentContainerStyle' | 'emptyContentContainerStyle'>) {
    const content = React.useMemo(
        () => ({ paddingHorizontal: STEP[x], paddingVertical: STEP[y], ...(top === undefined ? null : { paddingTop: top }), ...(headAligned ? { flexGrow: 1, justifyContent: 'flex-end' as const } : null) }),
        [x, y, top, headAligned],
    );
    const pad = { contentContainerStyle: content, ...(emptyGrow ? { emptyContentContainerStyle: LIST_GROW } : null) };
    return <List {...(rest as unknown as P)} {...pad} />;
}
/** The native transcript scroll host shares the available height with its parent. */
export const CHAT_SCROLL_HOST_LAYOUT = { style: { flexGrow: 1, flexShrink: 1 } } as const;

const LIST_GROW = { flexGrow: 1 } as const;

/**
 * A view that sizes only through a `style` object (an image or media view
 * owned by another module): draws `view` filling the Tamagui frame it sits
 * in. `<YStack width={44} height={44}><Filled view={ArtifactImage} … /></YStack>`.
 */
export function Filled<P extends object>({ view: View, ...rest }: { view: React.ComponentType<P> } & Omit<P, 'style'>) {
    return <View {...(rest as unknown as P)} style={FILLED} />;
}
const FILLED = { width: '100%', height: '100%' } as const;

/**
 * Desktop web only: a scrolling column over real DOM (no VirtualizedList),
 * overflow-y auto, with the browser's own scroll anchoring off so the
 * transcript's follow logic alone decides where the reader rests.
 */
export function DesktopScroll(props: React.ComponentProps<typeof YStack>) {
    return <YStack flex={1} overflowX="hidden" overflowY="auto" {...props} style={NO_SCROLL_ANCHOR as any} />;
}
const NO_SCROLL_ANCHOR = { overflowAnchor: 'none' } as const;

/**
 * The scrim as one press target that closes what lies over it (an in-window
 * overlay such as the desktop Workspace switcher): fills its parent in SCRIM.
 * `<ScrimButton label="Close Workspace switcher" onPress={close} />`.
 */
export function ScrimButton({ label, onPress, testID }: { label: string; onPress: () => void; testID?: string }) {
    return (
        <YStack position="absolute" top={0} right={0} bottom={0} left={0} backgroundColor={SCRIM}
            onPress={onPress} aria-label={label} accessibilityLabel={label} accessibilityRole="button" testID={testID} />
    );
}

/**
 * A scrolling page whose content is at least as tall as the view, so a column
 * inside can pin a mark to the top and its copy to the foot (an update gate).
 * `<GrowScroll><YStack flexGrow={1}>…</YStack></GrowScroll>`.
 */
export function GrowScroll(props: Omit<React.ComponentProps<typeof ScrollView>, 'contentContainerStyle'>) {
    return <ScrollView {...props} contentContainerStyle={GROW_CONTENT} />;
}
const GROW_CONTENT = { flexGrow: 1 } as const;

/**
 * An emoji-only glyph at one type style's size and no line height: on Android
 * an explicit line height sizes the line box from the first font alone and
 * clips the fallback emoji font's taller glyph.
 */
export function EmojiGlyph({ v = 'body', children, ...rest }: { v?: Variant; children?: React.ReactNode } & Omit<TextProps, 'fontSize' | 'fontFamily' | 'fontWeight' | 'lineHeight'>) {
    const { fontSize, fontFamily } = typeStyle(v, useTextSize());
    return <Text fontSize={fontSize} fontFamily={fontFamily} fontWeight="400" color="ink" {...rest}>{children}</Text>;
}

/**
 * Outsets a clipping child (a swipeable transcript row) by one step on each
 * side: the gutter a live identity ring (`ALIVE_RING_PAD`, 4 pt) paints
 * outside its tile. Pad the content back inside with `paddingHorizontal="1"`
 * so the copy column never moves.
 */
export function RingOutset({ children }: { children: React.ReactNode }) {
    return <YStack marginHorizontal={-STEP['1']}>{children}</YStack>;
}

/**
 * A run of prose over a body style its caller owns (MonoMarkdown and the live
 * draft take `textStyle` from TypedView): draws `body`, then the named `marks`
 * in order, then a document heading `level`'s type style, then `fade` (the
 * arriving tail's own style). With no `body` the run inherits its parent run.
 * Marks: `strong` semibold ink, `emphasis` semibold, `code` mono secondary,
 * `link` underlined, `brass` needsYou, `viewer` semibold on highlight, `quiet`
 * secondary. `<ProseRun body={textStyle} marks={['quiet']} selectable>…</ProseRun>`.
 */
export type ProseMark = 'strong' | 'emphasis' | 'code' | 'link' | 'brass' | 'viewer' | 'quiet';
const HEADING_LEVELS: ReadonlyArray<[Variant, ColorToken]> = [
    ['title', 'ink'], ['heading', 'ink'], ['heading', 'secondary'], ['body', 'secondary'], ['metaStrong', 'secondary'], ['meta', 'secondary'],
];
export function ProseRun({ body, marks, level, fade, children, ...rest }: Omit<TextProps, 'style'> & {
    body?: import('react-native').StyleProp<import('react-native').TextStyle>;
    marks?: ReadonlyArray<ProseMark | false | null | undefined>;
    level?: 1 | 2 | 3 | 4 | 5 | 6;
    fade?: import('react-native').TextStyle;
    children?: React.ReactNode;
}) {
    const t = useTheme() as Record<string, { val: string } | undefined>;
    const textSize = useTextSize();
    const marked = (marks ?? []).map(mark => {
        switch (mark) {
            case 'strong': return { fontFamily: SEMIBOLD, color: t.ink?.val };
            case 'emphasis': return { fontFamily: SEMIBOLD };
            case 'code': return { fontFamily: MONO, color: t.secondary?.val };
            case 'link': return { textDecorationLine: 'underline' as const };
            case 'brass': return { color: t.needsYou?.val };
            case 'viewer': return { fontFamily: SEMIBOLD, backgroundColor: t.highlight?.val };
            case 'quiet': return { color: t.secondary?.val };
            default: return null;
        }
    });
    const heading = level ? HEADING_LEVELS[level - 1] : undefined;
    const levelStyle = heading ? { ...typeStyle(heading[0], textSize), color: t[heading[1]]?.val } : null;
    return <Text {...rest} style={points([body, ...marked, levelStyle, fade]) as any}>{children}</Text>;
}

/**
 * A native text field owned by another module (HullDialogInput) that takes its
 * placeholder ink as a colour string: draws `input` with the theme value of
 * `placeholderInk` (default secondary). `<Placeheld input={HullDialogInput} placeholder="Search" … />`.
 */
export function Placeheld<P extends { placeholderTextColor?: unknown }>({ input: Input, placeholderInk = 'secondary', ...rest }: {
    input: React.ComponentType<P>; placeholderInk?: ColorToken;
} & Omit<P, 'placeholderTextColor'>) {
    const ink = (useTheme() as Record<string, { val: string } | undefined>)[placeholderInk]?.val;
    return <Input {...(rest as unknown as P)} placeholderTextColor={ink} />;
}

/**
 * A scannable code: dark modules on a white plate in every theme (a scanner
 * needs the contrast, so these inks are not chrome). `count` modules a side,
 * `dark(row, col)` says which are set, `module` is a module's size in points
 * and the quiet zone is one module. With no `dark`, the same-size empty plate.
 * `<QrTiles count={m.size} dark={(r, c) => m.get(r, c) === 1} module={6} />`.
 */
export function QrTiles({ count, dark, module, size, testID }: {
    count: number; dark?: (row: number, col: number) => boolean; module: number; size?: number; testID?: string;
}) {
    if (!dark) {
        return <YStack width={size} height={size} backgroundColor={QR_PAPER} borderRadius="sm" borderWidth={0.5} borderColor="secondary" testID={testID} />;
    }
    return (
        <YStack backgroundColor={QR_PAPER} padding={module} borderRadius="sm" testID={testID}>
            {Array.from({ length: count }, (_, row) => (
                <XStack key={row}>
                    {Array.from({ length: count }, (_, col) => (
                        <YStack key={col} width={module} height={module} backgroundColor={dark(row, col) ? QR_INK : QR_PAPER} />
                    ))}
                </XStack>
            ))}
        </YStack>
    );
}

/**
 * Letters drawn as art inside an SVG (react-native-svg `Text`, e.g. a person's
 * initial on their tile): one type style's face at a size in the drawing's own
 * viewBox units, so it scales with the tile, not with Text size.
 * `<DrawnType view={SvgText} v="heading" size={56} x={50} y={69} fill={…}>M</DrawnType>`.
 */
export function DrawnType<P extends object>({ view: View, v = 'heading', size, ...rest }: {
    view: React.ComponentType<P>; v?: Variant; size: number;
} & Omit<P, 'fontSize' | 'fontFamily'>) {
    return <View {...(rest as unknown as P)} fontSize={size} fontFamily={TYPE_SCALE[v].face} />;
}
