/**
 * The filter a list is narrowed with: a table of facets over its rows, the picked values as chips, and what is kept in
 * the browser. The rail's Tasks (`railFilter.ts`) and 判断待ち's questions (`askFilter.ts`) are two tables of it.
 */

/**
 * One facet of a filter. Its `options` are the chips its panel draws; `match` says whether a row holds one of them.
 * Values of one facet are OR (a row in either); facets are AND. `whenEmpty` decides a row while the facet has no value
 * picked.
 */
export interface Facet<T, C> {
  key: string;
  label: string;
  options: Array<{ value: string; label: string }>;
  match: (row: T, value: string, ctx: C) => boolean;
  whenEmpty?: (row: T, ctx: C) => boolean;
}

/** What the chips, the panel and the store read of a facet: not how it matches a row. */
export type FacetOptions = Pick<Facet<never, never>, "key" | "label" | "options">;

/** The picked values of each facet, by its key. A facet with none picked is absent. */
export type FacetSelection = Record<string, string[]>;

/** A condition shown as a chip under the 絞り込み button. */
export interface FacetChip {
  facet: string;
  value: string;
  label: string;
}

/** Whether any value is picked. */
export function facetActive(filter: FacetSelection): boolean {
  return Object.values(filter).some((v) => v.length > 0);
}

/** The rows every facet holds: its picked values, one of them; or `whenEmpty` with none picked. */
export function applyFacets<T, C>(rows: T[], filter: FacetSelection, ctx: C, facets: Facet<T, C>[]): T[] {
  return rows.filter((row) =>
    facets.every((f) => {
      const picked = filter[f.key] ?? [];
      if (picked.length === 0) return f.whenEmpty ? f.whenEmpty(row, ctx) : true;
      return picked.some((v) => f.match(row, v, ctx));
    }),
  );
}

/** The chips of the picked values, in the table's order. */
export function facetChips(filter: FacetSelection, facets: FacetOptions[]): FacetChip[] {
  return facets.flatMap((f) =>
    (filter[f.key] ?? []).flatMap((v) => {
      const o = f.options.find((x) => x.value === v);
      return o ? [{ facet: f.key, value: v, label: o.label }] : [];
    }),
  );
}

/** The filter with the value picked or, if it is picked, unpicked (a chip of the panel, or a chip's ×). */
export function toggleFacet(filter: FacetSelection, facet: string, value: string): FacetSelection {
  const cur = filter[facet] ?? [];
  const values = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
  const next = { ...filter, [facet]: values };
  if (values.length === 0) delete next[facet];
  return next;
}

/**
 * The filter kept under `key`. A value or facet that is not in the table any more is dropped, so an old or edited value
 * never filters on nothing; no store (no localStorage) or nothing kept is no condition.
 */
export function loadFacets(store: Pick<Storage, "getItem"> | undefined, key: string, facets: FacetOptions[]): FacetSelection {
  try {
    const v = JSON.parse(store?.getItem(key) ?? "null") as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
    const kept: FacetSelection = {};
    for (const f of facets) {
      const picked = (v as Record<string, unknown>)[f.key];
      const values = Array.isArray(picked) ? picked.filter((x): x is string => typeof x === "string" && f.options.some((o) => o.value === x)) : [];
      if (values.length > 0) kept[f.key] = values;
    }
    return kept;
  } catch {
    return {};
  }
}

/** Keeps `filter` under `key`; no condition is kept as nothing, so the next load starts with none too. */
export function saveFacets(store: Pick<Storage, "setItem" | "removeItem">, key: string, filter: FacetSelection): void {
  if (facetActive(filter)) store.setItem(key, JSON.stringify(filter));
  else store.removeItem(key);
}

/** The browser's storage for a kept filter; none where there is no localStorage (a server render, a test). */
export const facetStore = (): Storage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);
