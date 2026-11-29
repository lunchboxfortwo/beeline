type PostgresTextMode = 'replace' | 'strip-nul';

/** Sanitizing keeps the text's declared origin. */
export function pgText<Text extends string>(value: Text, mode: PostgresTextMode = 'replace'): Text {
  return (mode === 'strip-nul' ? value.replace(/\0/g, '') : value.replace(/[\u0000\uD800-\uDFFF]/gu, '\uFFFD')) as Text;
}

/** Clean JSON.stringify output, including keys. Consume escaped backslashes
 * so literal text like "\\u0000" does not count as a Unicode escape. */
export function pgJsonText(json: string, mode: PostgresTextMode = 'replace'): string {
  return json.replace(/\\(?:\\|u([0-9a-f]{4}))/g, (escape, hex?: string) => {
    if (!hex) return escape;
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    const cleaned = pgText(character, mode);
    return cleaned === character ? escape : cleaned;
  });
}
