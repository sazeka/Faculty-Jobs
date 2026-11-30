#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { loadCampusConfigs } from "./lib/campus-config.js";
import { canonicalizeUrl, clean, normalizeNameKey, inferPlatformFromUrl } from "./lib/url-normalization.js";
import {
  parseCsv,
  mapIpedsRows,
  buildLookupByName,
  buildRelaxedLookupByName,
  relaxedInstitutionNameKey,
} from "./lib/ipeds.js";
import { deriveCoverageStatus, deriveJobPresenceStatus } from "./lib/institution-coverage.js";
import { canonicalInstitutionName } from "./lib/institution-aliases.js";
import { institutionMetadataOverride } from "./lib/institution-metadata-overrides.js";
import { isSuspiciousSyntheticCareerUrl } from "./lib/institution-audit.js";
import { appendUniqueInstitutionNote, dedupeNotesText } from "./lib/institution-notes.js";
import { isCareerLinkQuarantineApplicable } from "./lib/career-link-quarantine.js";
import { buildInstitutionResolver, isJobsOnlyRow, JOBS_ONLY_NOTE } from "./lib/institution-identity.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const JOBS_PATH = path.join(ROOT, "public", "jobs.json");
const OUT_PATH = path.join(ROOT, "data", "institutions-master.json");
const OVERRIDES_PATH = path.join(ROOT, "data", "career-url-overrides.json");
const LINK_STATUS_PATH = path.join(ROOT, "generated", "institution-link-status.json");
const QUARANTINE_PATH = path.join(ROOT, "generated", "career-link-quarantine.json");
const IPEDS_DIR = path.join(ROOT, "data", "ipeds");

// Load a normalized-name → metadata lookup from the latest IPEDS hd*.csv so that
// state/control/level/is_degree_granting are always populated from the source of
// truth, instead of perpetually carrying forward null from the previous master.
function buildIpedsLookup() {
  try {
    const files = fs
      .readdirSync(IPEDS_DIR)
      .filter((f) => /^hd\d{4}\.csv$/i.test(f))
      .sort();
    if (files.length === 0) return { lookup: new Map(), relaxedLookup: new Map(), unitidLookup: new Map(), file: null };
    const file = files[files.length - 1]; // latest year
    const rows = parseCsv(fs.readFileSync(path.join(IPEDS_DIR, file), "utf8"));
    const mapped = mapIpedsRows(rows);
    return {
      lookup: buildLookupByName(mapped),
      relaxedLookup: buildRelaxedLookupByName(mapped),
      unitidLookup: new Map(mapped.filter((row) => row.unitid).map((row) => [row.unitid, row])),
      file,
    };
  } catch {
    return { lookup: new Map(), relaxedLookup: new Map(), unitidLookup: new Map(), file: null };
  }
}

function readJsonOrNull(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function buildOverridesMap() {
  const data = readJsonOrNull(OVERRIDES_PATH);
  const rows = Array.isArray(data?.overrides) ? data.overrides : [];
  const map = new Map();
  for (const row of rows) {
    const name = canonicalInstitutionName(row?.name);
    if (!name) continue;
    map.set(normalizeNameKey(name), {
      homepage_url: canonicalizeUrl(row?.homepage_url),
      career_url: canonicalizeUrl(row?.career_url),
      platform_type: clean(row?.platform_type) || null,
      coverage_source: clean(row?.coverage_source) || null,
      notes: clean(row?.notes) || null,
      manually_verified_at: clean(row?.manually_verified_at) || null,
    });
  }
  return map;
}

function buildLinkStatusMap() {
  const data = readJsonOrNull(LINK_STATUS_PATH);
  const rows = Array.isArray(data?.institutions) ? data.institutions : [];
  const map = new Map();
  for (const row of rows) {
    const name = canonicalInstitutionName(row?.name);
    if (!name) continue;
    map.set(normalizeNameKey(name), row);
  }
  return map;
}

function buildQuarantineMap() {
  const data = readJsonOrNull(QUARANTINE_PATH);
  const rows = Array.isArray(data?.institutions) ? data.institutions : [];
  return new Map(
    rows
      .map((row) => [normalizeNameKey(canonicalInstitutionName(row?.name)), row])
      .filter(([name]) => Boolean(name))
  );
}

function main() {
  const configured = loadCampusConfigs();
  const {
    lookup: ipedsByName,
    relaxedLookup: ipedsByRelaxedName,
    unitidLookup: ipedsByUnitid,
    file: ipedsFile,
  } = buildIpedsLookup();

  const existing = readJsonOrNull(OUT_PATH);
  const existingMap = new Map();
  for (const row of Array.isArray(existing?.institutions) ? existing.institutions : []) {
    const canonicalName = canonicalInstitutionName(row?.name);
    const canonicalKey = normalizeNameKey(canonicalName);
    const prior = existingMap.get(canonicalKey);
    const aliases = new Set([...(prior?.aliases || []), ...(row?.aliases || [])]);
    if (clean(row?.name) && clean(row?.name) !== canonicalName) aliases.add(clean(row.name));
    const merged = prior
      ? { ...row, ...prior, name: canonicalName, aliases: [...aliases].sort() }
      : { ...row, name: canonicalName, aliases: [...aliases].sort() };
    existingMap.set(canonicalKey, merged);
  }

  // Fold new spellings of known colleges into their existing row instead of
  // minting a duplicate. Anchors are configured campuses plus curated master
  // rows; rows that exist only because a job carried that label are not.
  const configuredNames = configured.map((c) => canonicalInstitutionName(c.name)).filter(Boolean);
  const anchors = [
    ...configuredNames.map((name) => existingMap.get(normalizeNameKey(name)) || { name }),
    ...[...existingMap.values()].filter((row) => !isJobsOnlyRow(row)),
  ];
  const resolveInstitution = buildInstitutionResolver({
    anchors,
    ipedsByName,
    ipedsByRelaxedName,
    nameKey: normalizeNameKey,
    relaxedKey: relaxedInstitutionNameKey,
  });
  const foldedAliases = new Map(); // anchor name key -> Set of folded labels
  const recordFold = (label, target) => {
    const targetKey = normalizeNameKey(target);
    if (!foldedAliases.has(targetKey)) foldedAliases.set(targetKey, new Set());
    foldedAliases.get(targetKey).add(clean(label));
  };

  // Jobs-only rows left over from earlier runs that now resolve to an anchor.
  for (const [key, row] of [...existingMap.entries()]) {
    if (!isJobsOnlyRow(row)) continue;
    const target = resolveInstitution(row.name);
    if (!target || normalizeNameKey(target) === key) continue;
    existingMap.delete(key);
    for (const label of [row.name, ...(row.aliases || [])]) recordFold(label, target);
  }

  const jobsData = readJsonOrNull(JOBS_PATH) || {};
  const jobs = Array.isArray(jobsData.jobs) ? jobsData.jobs : [];
  const jobCountByCollege = new Map();
  for (const j of jobs) {
    let name = canonicalInstitutionName(j?.college);
    if (!name) continue;
    const target = resolveInstitution(name);
    if (target && target !== name) {
      recordFold(name, target);
      name = target;
    }
    jobCountByCollege.set(name, (jobCountByCollege.get(name) || 0) + 1);
  }
  const foldedCount = [...foldedAliases.values()].reduce((n, s) => n + s.size, 0);
  if (foldedCount) console.log(`Folded ${foldedCount} job-feed label variant(s) into existing institutions`);

  const overrides = buildOverridesMap();
  const linkStatusByName = buildLinkStatusMap();
  const quarantineByName = buildQuarantineMap();

  const result = [];
  const seen = new Set();

  const buildUrls = (name, configuredUrl, prev) => {
    const key = normalizeNameKey(name);
    const ov = overrides.get(key);

    const homepage_url = canonicalizeUrl(
      ov?.homepage_url || prev?.homepage_url || configuredUrl || prev?.career_url
    );
    const candidateCareerUrl = canonicalizeUrl(
      ov?.career_url ||
      configuredUrl ||
      prev?.career_url ||
      (prev?.national_reconciliation_status === "missing_career_url" ? null : prev?.homepage_url)
    );
    const career_url = isSuspiciousSyntheticCareerUrl(candidateCareerUrl) ? null : candidateCareerUrl;
    const platform_type = clean(ov?.platform_type || prev?.platform_type) || inferPlatformFromUrl(career_url) || "generic";
    const coverage_source = clean(ov?.coverage_source || prev?.coverage_source) || null;

    return {
      homepage_url,
      career_url,
      platform_type,
      coverage_source,
      has_curated_shared_source: Boolean(clean(ov?.coverage_source)),
      override_notes: ov?.notes || null,
      manually_verified_at: ov?.manually_verified_at || null,
    };
  };

  const applyVerification = (row, { isConfigured = false, hasSharedSource = false } = {}) => {
    const key = normalizeNameKey(row.name);
    const link = linkStatusByName.get(key);
    const quarantine = quarantineByName.get(key);
    const isQuarantined = isCareerLinkQuarantineApplicable({
      candidateCareerUrl: row.career_url,
      quarantineCareerUrl: quarantine?.career_url,
      quarantineCheckedAt: quarantine?.checked_at,
      manuallyVerifiedAt: row.manually_verified_at,
    });
    const linkMatchesCandidate =
      canonicalizeUrl(link?.career_url) === canonicalizeUrl(row.career_url);
    const manualVerifiedAt = Date.parse(row.manually_verified_at || "");
    const linkVerifiedAt = Date.parse(link?.last_verified_at || "");
    const manualVerificationIsCurrent =
      Number.isFinite(manualVerifiedAt) &&
      (!linkMatchesCandidate || !Number.isFinite(linkVerifiedAt) || manualVerifiedAt > linkVerifiedAt);

    const verification_status =
      (isQuarantined ? "quarantined_broken_link" : null) ||
      (manualVerificationIsCurrent ? "manually_verified" : null) ||
      (linkMatchesCandidate ? clean(link?.verification_status) : null) ||
      clean(row.verification_status) ||
      "unchecked";

    const last_verified_at = link?.last_verified_at || row.last_verified_at || null;

    const merged = {
      ...row,
      verification_status,
      last_verified_at,
      quarantined_career_url: isQuarantined ? row.career_url : null,
    };

    // The quarantine flag comes from a separate, shallow link-health checker
    // (plain HTTP fetch, no JS rendering) — it can disagree with the real
    // Playwright-based scraper, which doesn't consult quarantine state at all
    // and reads server.js's own hardcoded url directly. A URL the real scraper
    // just pulled real jobs from is empirically not broken this run, no matter
    // what the shallow checker thinks — forcing coverage_status to "missing"
    // here regardless of last_seen_job_count was hiding institutions with
    // active, real coverage (confirmed: Kennesaw State, Farmingdale State
    // College, SUNY System, Brigham Young University, and Columbia University
    // all showed real non-zero job counts while still reporting "missing").
    if (isQuarantined && !(row.last_seen_job_count > 0)) {
      merged.career_url = null;
      merged.notes = appendUniqueInstitutionNote(
        merged.notes,
        "Quarantined due to repeated broken career link checks."
      );
    }

    merged.coverage_status = deriveCoverageStatus({
      isConfigured,
      hasSharedSource,
      careerUrl: merged.career_url,
      verificationStatus: merged.verification_status,
      jobCount: merged.last_seen_job_count,
    });
    merged.job_presence_status = deriveJobPresenceStatus(merged.last_seen_job_count);

    return merged;
  };

  for (const rawConfig of configured) {
    const c = { ...rawConfig, name: canonicalInstitutionName(rawConfig.name) };
    const key = normalizeNameKey(c.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = existingMap.get(key) || {};
    const currentJobCount = jobCountByCollege.get(c.name) || 0;
    const urls = buildUrls(c.name, c.career_url, prev);

    result.push(
      applyVerification({
        // Carry forward everything from the previous record by default (e.g.
        // last_discovery_attempt_at/last_discovery_status/discovery_attempts
        // set by agent-career-discovery.js) — this rebuild only knows how to
        // recompute the fields explicitly overridden below. Without this
        // spread, running it silently wiped discovery-agent state on every
        // nightly build:frontend, resetting retry ordering to scratch daily.
        ...prev,
        unitid: prev.unitid || null,
        name: c.name,
        aliases: Array.isArray(prev.aliases) ? prev.aliases : [],
        state: prev.state || null,
        sector: prev.sector || null,
        level: prev.level || null,
        control: prev.control || null,
        is_degree_granting: typeof prev.is_degree_granting === "boolean" ? prev.is_degree_granting : null,
        homepage_url: urls.homepage_url,
        career_url: urls.career_url,
        platform_type: urls.platform_type,
        coverage_source: urls.coverage_source,
        last_seen_job_count: currentJobCount,
        last_checked_at: new Date().toISOString(),
        notes: appendUniqueInstitutionNote(prev.notes, urls.override_notes),
        manually_verified_at: urls.manually_verified_at || prev.manually_verified_at || null,
      }, { isConfigured: true, hasSharedSource: Boolean(urls.coverage_source) })
    );
  }

  for (const [college, count] of jobCountByCollege.entries()) {
    const key = normalizeNameKey(college);
    if (seen.has(key)) continue;
    // Mark seen now, not just for `configured` rows above — otherwise the
    // preserved-snapshot pass below doesn't know this institution was already
    // handled here and pushes a second, stale record for the same name (e.g. a
    // USG/TCSG/CSU-system campus with real jobs from a shared aggregator scraper
    // gets a correct "covered" entry here AND a leftover "missing" entry below,
    // carried over from before it ever had job attribution).
    seen.add(key);
    const prev = existingMap.get(key) || {};
    const urls = buildUrls(college, prev?.career_url, prev);

    result.push(
      applyVerification({
        ...prev,
        unitid: prev.unitid || null,
        name: college,
        aliases: Array.isArray(prev.aliases) ? prev.aliases : [],
        state: prev.state || null,
        sector: prev.sector || null,
        level: prev.level || null,
        control: prev.control || null,
        is_degree_granting: typeof prev.is_degree_granting === "boolean" ? prev.is_degree_granting : null,
        homepage_url: urls.homepage_url,
        career_url: urls.career_url,
        platform_type: urls.platform_type,
        coverage_source: urls.coverage_source,
        last_seen_job_count: count,
        last_checked_at: new Date().toISOString(),
        // Self-heal any duplicate sentences already carried forward on prev.notes
        // (issue #161) even though this branch doesn't append anything new.
        notes: dedupeNotesText(prev.notes) || JOBS_ONLY_NOTE,
      })
    );
  }

  for (const [key, prev] of existingMap.entries()) {
    if (seen.has(key)) continue;
    const urls = buildUrls(prev.name, prev.career_url, prev);

    result.push(
      applyVerification({
        ...prev,
        unitid: prev.unitid || null,
        name: prev.name || null,
        aliases: Array.isArray(prev.aliases) ? prev.aliases : [],
        state: prev.state || null,
        sector: prev.sector ?? null,
        level: prev.level || null,
        control: prev.control || null,
        is_degree_granting: typeof prev.is_degree_granting === "boolean" ? prev.is_degree_granting : null,
        homepage_url: urls.homepage_url,
        career_url: urls.career_url,
        platform_type: urls.platform_type,
        coverage_source: urls.coverage_source,
        // This row is not emitted by a standalone config in the current run.
        // Preserve its latest observation because shared system scrapers can
        // attribute jobs to campuses that do not have their own config row.
        last_seen_job_count: Number(prev.last_seen_job_count || 0),
        last_checked_at: new Date().toISOString(),
        // Self-heal any duplicate sentences already carried forward on prev.notes
        // (issue #161) even though this branch doesn't append anything new.
        notes: dedupeNotesText(prev.notes) || "Preserved from previous master snapshot.",
      }, {
        // Shared system scrapers emit member-campus names without requiring a
        // duplicate standalone scraper config or campus-specific career URL.
        hasSharedSource:
          urls.has_curated_shared_source ||
          (prev.national_reconciliation_status === "missing_career_url"
            ? false
            : Boolean(urls.coverage_source) ||
              prev.coverage_status === "covered" ||
              prev.notes === JOBS_ONLY_NOTE),
      })
    );
  }

  for (const r of result) {
    const folded = foldedAliases.get(normalizeNameKey(r.name));
    if (!folded) continue;
    const aliases = new Set(r.aliases || []);
    for (const label of folded) if (label && label !== r.name) aliases.add(label);
    r.aliases = [...aliases].sort();
  }

  // Enrich every record with IPEDS metadata (state/control/level/sector/unitid).
  // IPEDS is the source of truth; fall back to the prior value only when the name
  // doesn't match a known institution.
  let ipedsMatched = 0;
  for (const r of result) {
    const hit =
      (r.unitid ? ipedsByUnitid.get(Number(r.unitid)) : null) ||
      ipedsByName.get(normalizeNameKey(r.name)) ||
      ipedsByRelaxedName.get(relaxedInstitutionNameKey(r.name));
    if (!hit) continue;
    ipedsMatched += 1;
    r.unitid = r.unitid || hit.unitid || null;
    r.city = hit.city || r.city || null;
    r.state = hit.state || r.state || null;
    r.sector = hit.sector ?? r.sector ?? null;
    r.level = hit.level || r.level || null;
    r.control = hit.control || r.control || null;
    if (typeof hit.is_degree_granting === "boolean") r.is_degree_granting = hit.is_degree_granting;
    r.metadata_source = "IPEDS";
  }
  let metadataOverridesApplied = 0;
  for (const r of result) {
    if (r.state && r.control && r.level) continue;
    const override = institutionMetadataOverride(r.name);
    if (!override) continue;
    metadataOverridesApplied += 1;
    r.state = r.state || override.state;
    r.control = r.control || override.control;
    r.level = r.level || override.level;
    r.is_degree_granting = r.is_degree_granting ?? true;
    r.metadata_source = "curated override";
  }
  if (ipedsFile) {
    console.log(`Enriched ${ipedsMatched}/${result.length} institutions from IPEDS (${ipedsFile})`);
    console.log(`Applied ${metadataOverridesApplied} curated metadata overrides`);
  } else {
    console.warn("No IPEDS hd*.csv found in data/ipeds — state/control/level not enriched.");
  }

  const filtered = result.filter((r) => String(r?.control || "").toLowerCase() !== "private for-profit");
  filtered.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

  const out = {
    generatedAt: new Date().toISOString(),
    source: {
      ...(existing?.source || {}),
      configuredFrom: "server.js",
      jobsFrom: path.relative(ROOT, JOBS_PATH),
      overridesFrom: path.relative(ROOT, OVERRIDES_PATH),
      linkStatusFrom: path.relative(ROOT, LINK_STATUS_PATH),
      quarantineFrom: path.relative(ROOT, QUARANTINE_PATH),
      ipedsFrom: ipedsFile ? path.relative(ROOT, path.join(IPEDS_DIR, ipedsFile)) : null,
      note: "Coverage reflects configured, usable career sources; job_presence_status and last_seen_job_count separately describe jobs found in the latest available scrape observation. Includes homepage_url + career_url split, override priority, link verification/quarantine metadata, and IPEDS-enriched state/control/level.",
    },
    counts: {
      totalInstitutions: filtered.length,
      covered: filtered.filter((r) => r.coverage_status === "covered").length,
      missing: filtered.filter((r) => r.coverage_status === "missing").length,
      quarantined: filtered.filter((r) => r.verification_status === "quarantined_broken_link").length,
    },
    institutions: filtered,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + "\n", "utf8");
  console.log(`Wrote ${path.relative(ROOT, OUT_PATH)} (${out.counts.totalInstitutions} institutions)`);
}

main();
