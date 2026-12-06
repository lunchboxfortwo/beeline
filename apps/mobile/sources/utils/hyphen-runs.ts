/** Split a name into runs that each end at a hyphen, so it wraps only at '-' boundaries. */
export function hyphenRuns(name: string): string[] {
    return name.match(/[^-]*-|[^-]+$/g) ?? [''];
}
