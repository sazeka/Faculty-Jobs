// Resolves job-feed college labels to an institution row that already exists,
// so a new spelling of a known college ("Feather River College",
// "Alexandria Technical and Community College", "San José City College")
// folds into that row instead of becoming a second row with the same UNITID
// or no IPEDS metadata at all — which fails the strict institution audit.

const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
const defaultKey = (value) => clean(value).toLowerCase();

// The note build-institutions-master.js writes on rows that exist only because
// a job carried that college label, with no curated config, URL or notes.
export const JOBS_ONLY_NOTE = "Present in jobs data but missing from explicit campus config.";

export function isJobsOnlyRow(row) {
  if (!row) return false;
  if (clean(row.career_url) || clean(row.coverage_source)) return false;
  const notes = clean(row.notes);
  return !notes || notes === JOBS_ONLY_NOTE;
}

/**
 * Build a resolver over "anchor" rows (configured campuses and curated master
 * rows). resolve(name) returns the anchor's name when the label matches an
 * anchor's name or stored alias, or when IPEDS maps the label to a UNITID that
 * exactly one anchor holds. Ambiguous matches (an alias or UNITID shared by
 * several anchors, e.g. branch campuses) return null so nothing is merged.
 */
export function buildInstitutionResolver({
  anchors = [],
  ipedsByName = new Map(),
  ipedsByRelaxedName = new Map(),
  nameKey = defaultKey,
  relaxedKey = defaultKey,
} = {}) {
  const byName = new Map();
  const byAlias = new Map();
  const byUnitid = new Map();
  const add = (map, k, name) => {
    if (!k) return;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(name);
  };

  for (const anchor of anchors) {
    const name = clean(anchor?.name);
    if (!name) continue;
    add(byName, nameKey(name), name);
    for (const alias of anchor.aliases || []) add(byAlias, nameKey(alias), name);
    if (anchor.unitid != null && anchor.unitid !== "") add(byUnitid, String(anchor.unitid), name);
  }

  const unique = (set) => (set && set.size === 1 ? [...set][0] : null);

  return function resolve(label) {
    const name = clean(label);
    if (!name) return null;
    const k = nameKey(name);
    if (byName.has(k)) return unique(byName.get(k));
    const viaAlias = unique(byAlias.get(k));
    if (viaAlias) return viaAlias;
    const hit = ipedsByName.get(k) || ipedsByRelaxedName.get(relaxedKey(name));
    if (hit?.unitid == null) return null;
    return unique(byUnitid.get(String(hit.unitid)));
  };
}
