// Every model, grouped by family: one block per family with its maker's mark, then one row per version.
// Families are ordered by how well their best version matches this computer, so what fits comes first.
import React from 'react'
import { ModelRow } from './models.jsx'
import { FitBadge, ModelMark } from './viz.jsx'

const ORDER = { smooth: 3, ok: 2, slow: 1, no: 0 }

export function groupByFamily(models, families) {
  const groups = new Map()
  for (const m of models) {
    const key = m.family && families?.[m.family] ? m.family : `:${m.id}`
    if (!groups.has(key)) groups.set(key, { key, info: families?.[m.family] || { name: m.name, maker: '', blurb: '' }, models: [] })
    groups.get(key).models.push(m)
  }
  const out = [...groups.values()]
  // The state already lists models best-first; a family takes the place of its best model.
  for (const g of out) {
    // Versions that fit come before versions that do not (a stable sort keeps the catalog order otherwise).
    g.models.sort((a, c) => ORDER[c.fit.level] - ORDER[a.fit.level])
    g.best = g.models[0]
  }
  return out.sort((a, b) => ORDER[b.best.fit.level] - ORDER[a.best.fit.level])
}

export function FamilyList({ state, reload, busy, onStart }) {
  const groups = groupByFamily(state.models, state.families)
  return (
    <div className="lm-families">
      {groups.map(g => (
        <section key={g.key} className={`lm-family is-${g.best.fit.level}`}>
          <header className="lm-family-head">
            <ModelMark model={g.models[0]} families={state.families} large />
            <div className="lm-grow">
              <h4>{g.info.name}{g.info.maker ? <span className="lm-muted lm-small">　{g.info.maker}</span> : null}</h4>
              {g.info.blurb ? <p className="lm-small lm-muted">{g.info.blurb}</p> : null}
            </div>
            <div className="lm-family-sum">
              <span className="lm-small lm-muted">{g.models.length > 1 ? `${g.models.length} 个版本，这台电脑最好能到` : '这台电脑'}</span>
              <FitBadge fit={g.best.fit} bench={g.best.bench} />
            </div>
          </header>
          <ul className="lm-models">
            {g.models.map(m => (
              <ModelRow key={m.id} model={m} recommended={m.id === state.recommended} server={state.server} jobs={state.jobs} busy={busy} reload={reload} onStart={onStart} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
