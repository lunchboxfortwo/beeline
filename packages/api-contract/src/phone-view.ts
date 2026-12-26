type Decl = { readonly read: (item: Record<string, unknown>) => unknown; readonly required: boolean };
type Value<F> = F extends { readonly read: (...args: never[]) => infer R } ? Exclude<R, undefined | null> : never;
type Fields<S> = { [K in keyof S as S[K] extends { readonly required: true } ? K : never]: Value<S[K]> } & { [K in keyof S as S[K] extends { readonly required: false } ? K : never]?: Value<S[K]> };
type Missing<A, B> = Exclude<keyof A, keyof B>;

/** One field list. Required keys are present; optional keys are omitted when unread. */
export type ViewOf<S> = Readonly<Fields<S>>;
export type Align<Fields, Spec> = Missing<Fields, Spec> extends never ? Missing<Spec, Fields> extends never ? Spec : { readonly 'reader with no field': Missing<Spec, Fields> } : { readonly 'field with no reader': Missing<Fields, Spec> };

export const required = <T>(read: (item: Record<string, unknown>) => T | undefined | null) => ({ read, required: true as const });
export const optional = <T>(read: (item: Record<string, unknown>) => T | undefined | null) => ({ read, required: false as const });

export function view<S extends Record<string, Decl>>(spec: S) {
  return {
    read(value: unknown): ViewOf<S> | null {
      const item = record(value);
      if (!item) return null;
      const out: Record<string, unknown> = {};
      for (const [key, declared] of Object.entries(spec)) {
        const part = declared.read(item);
        if (part === undefined || part === null) {
          if (declared.required) return null;
          continue;
        }
        out[key] = part;
      }
      return out as ViewOf<S>;
    },
  };
}

export type SurfaceReader<T> = (value: unknown) => T | null;

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function field<K extends string, V>(
  key: K,
  value: V | undefined | null,
): { [P in K]?: Exclude<V, undefined> } {
  return value === undefined || value === null
    ? {}
    : ({ [key]: value } as { [P in K]: Exclude<V, undefined> });
}

export function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

export function readList<T>(value: unknown, read: SurfaceReader<T>, limit?: number): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: T[] = [];
  for (const entry of value) {
    const item = read(entry);
    if (!item) continue;
    items.push(item);
    if (limit !== undefined && items.length >= limit) break;
  }
  return items;
}
