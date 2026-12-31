import { facetChips, toggleFacet, type FacetOptions, type FacetSelection } from "../facetFilter.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";

/**
 * The search box, the 絞り込み panel, the picked conditions as chips and 解除 over a list. What is picked and searched is
 * the caller's state; `prefix` names the caller's elements (`rail-search`, `asks-filter`, ...) beside the shared `facet-*` ones.
 */
export function FacetFilter(props: { prefix: "rail" | "asks"; q: string; onQ: (q: string) => void; searchLabel: string; facets: FacetOptions[]; filter: FacetSelection; onChange: (next: FacetSelection) => void }) {
  const { prefix, facets, filter } = props;
  const chips = facetChips(filter, facets);
  return (
    <>
      <div className="facet-bar">
        <input className={`facet-search ${prefix}-search`} aria-label={props.searchLabel} placeholder={t(home.search)} value={props.q} onChange={(e) => props.onQ(e.target.value)} />
        <details className={`facet-filter ${prefix}-filter`}>
          <summary>
            {t(home.railFilter)}
            {chips.length > 0 ? ` ${chips.length}` : ""}
          </summary>
          <div className={`facet-body ${prefix}-filter-body`}>
            {facets.map((f) => (
              <div key={f.key} className="facet-group">
                <span className="facet-label">{f.label}</span>
                <div className="chips">
                  {f.options.map((o) => {
                    const on = (filter[f.key] ?? []).includes(o.value);
                    return (
                      <button key={o.value} className={`chip${on ? " on" : ""}`} aria-pressed={on} onClick={() => props.onChange(toggleFacet(filter, f.key, o.value))}>
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </details>
      </div>
      {chips.length > 0 && (
        <div className={`facet-chips ${prefix}-chips`}>
          {chips.map((c) => (
            <button key={`${c.facet}:${c.value}`} className="chip on" onClick={() => props.onChange(toggleFacet(filter, c.facet, c.value))}>
              {c.label} ×
            </button>
          ))}
          <button className="ghost" onClick={() => props.onChange({})}>
            {t(home.railFilterClear)}
          </button>
        </div>
      )}
    </>
  );
}
