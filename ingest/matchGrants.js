import { supabase } from "./supabaseClient.js";

/**
 * Computes a fit score between every district and every active grant, then
 * stores the results in district_grant_matches. The frontend can then just
 * query that table directly instead of recomputing this logic in the browser.
 *
 * NEED DIMENSIONS — each tied to a real column on `districts` and a set of
 * real `focus_area` tags used on `grants`. A district's need level (1=Low,
 * 2=Medium, 3=High) is estimated from public CDE/Census data, not self-reported.
 */
const NEED_DIMENSIONS = [
  {
    key: "equity",
    label: "Equity & economic need",
    tags: ["equity", "community_support"],
    level(d) {
      const v = d.frl_rate;
      if (v == null) return null;
      return v > 55 ? 3 : v > 30 ? 2 : 1;
    },
  },
  {
    key: "ell",
    label: "English language learners",
    tags: ["ell"],
    level(d) {
      const v = d.ell_rate;
      if (v == null) return null;
      return v > 25 ? 3 : v > 10 ? 2 : 1;
    },
  },
  {
    key: "sped",
    label: "Special education",
    tags: ["special_education"],
    level(d) {
      const v = d.special_education_rate;
      if (v == null) return null;
      return v > 15 ? 3 : v > 10 ? 2 : 1;
    },
  },
  {
    key: "gifted",
    label: "Gifted & talented capacity",
    tags: ["equity", "research"],
    level(d) {
      const v = d.gifted_rate;
      if (v == null) return null;
      return v < 5 ? 3 : v < 10 ? 2 : 1;
    },
  },
  {
    key: "operating",
    label: "Operating capacity",
    tags: ["school_improvement", "community_support"],
    level(d, benchmark) {
      const v = d.per_pupil_revenue;
      if (v == null || !benchmark) return null;
      const ratio = v / benchmark;
      return ratio < 0.85 ? 3 : ratio < 1.0 ? 2 : 1;
    },
  },
  {
    key: "rural",
    label: "Rural & workforce access",
    tags: ["workforce", "career_readiness"],
    level(d) {
      const setting = (d.districtSetting || "").toLowerCase();
      if (!setting) return null;
      if (setting.includes("rural")) return 3;
      if (setting.includes("town")) return 2;
      return 1;
    },
  },
  {
    key: "small",
    label: "District capacity",
    tags: ["workforce", "community_support"],
    level(d) {
      const v = d.total_enrollment;
      if (v == null) return null;
      return v < 1000 ? 3 : v < 10000 ? 2 : 1;
    },
  },
];

const NEED_WEIGHT = 0.7;
const AMOUNT_WEIGHT = 0.3;
const MAX_MATCHES_PER_DISTRICT = 30; // store the top N, not all ~600 grants x 181 districts

/**
 * STRICT ELIGIBILITY + DEADLINE FILTER
 *
 * Unlike a score penalty, a grant that school districts clearly cannot apply
 * for is REMOVED from the candidate list before ranking, so it can never
 * show up in a district's top 30. Rules, in order:
 *   1. Deadline already passed            -> excluded.
 *   2. No eligibility text                -> kept (missing data is not a "no").
 *   3. Text names districts/K-12/LEA/BOCES/charter schools, or is open to any
 *      applicant ("unrestricted")         -> kept.
 *   4. Text names only other applicant types (faith-based, universities,
 *      nonprofits, tribes, individuals, businesses, state/city/county
 *      governments) and no district       -> excluded.
 *   5. Anything else (ambiguous wording)  -> kept.
 */
const DISTRICT_POSITIVE_PATTERNS = [
  /school district/, /independent school district/, /local education agenc/,
  /\blea\b/, /\bk-?12\b/, /public school/, /\bboces\b/, /charter school/,
  /school board/, /education agenc/, /unrestricted/, /any type of recipient/,
  /open to all/, /elementary and secondary/, /\bschools?\b.{0,20}\beligible/,
];
const NON_DISTRICT_PATTERNS = [
  // faith-based
  /faith[- ]based/, /\bchurch(es)?\b/, /house[s]? of worship/, /religious/, /congregation/, /\bministr(y|ies)\b/,
  // higher education / research
  /institutions? of higher education/, /higher education/, /universit(y|ies)/,
  /\bcolleges?\b(?!\s*(and|&|-)\s*career)(?!\s*(readiness|ready))/, /graduate student/, /research institution/,
  // nonprofits / for-profit / individuals
  /nonprofit/, /non-profit/, /501\(c\)/, /for-profit/, /small business/, /\bindividuals?\b/,
  /\bbusinesses\b/, /\bcompan(y|ies)\b/,
  // other governments
  /tribal/, /native american tribes/, /state governments?/, /county governments?/,
  /city or township/, /municipal/, /state agenc/,
];

function parseDeadline(grant) {
  if (grant.deadline_date) {
    const d = new Date(grant.deadline_date + "T23:59:59");
    if (!isNaN(d)) return d;
  }
  const text = grant.deadline_text || "";
  const m = text.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (!m) return null;
  const d = new Date(`${m[1]} ${m[2]}, ${m[3]} 23:59:59`);
  return isNaN(d) ? null : d;
}

function isExpired(grant, now = new Date()) {
  const d = parseDeadline(grant);
  return d != null && d < now;
}

function eligibilityVerdict(grant) {
  const text = ((grant.eligibility_requirements || "") + "").toLowerCase();
  if (!text.trim()) return { allowed: true, reason: "no eligibility text" };
  if (DISTRICT_POSITIVE_PATTERNS.some((p) => p.test(text))) return { allowed: true, reason: "names districts/K-12 or open to all" };
  const hit = NON_DISTRICT_PATTERNS.find((p) => p.test(text));
  if (hit) return { allowed: false, reason: `only other applicant types (${hit})` };
  return { allowed: true, reason: "ambiguous eligibility wording" };
}

function isCandidateGrant(grant, now = new Date()) {
  if (isExpired(grant, now)) return false;
  return eligibilityVerdict(grant).allowed;
}

/**
 * SCHOOL RELEVANCE (a score multiplier, never an exclusion)
 * Catches grants that pass the eligibility check but have nothing to do with
 * schools. Missing text is never held against a grant:
 *   - CDE grants are school-related by definition        -> 1.0
 *   - real text (description/eligibility) with school terms -> 1.0 (2+) / 0.85 (1)
 *   - real text with NO school terms                      -> 0.4
 *   - little/no text: judged on title only                -> 1.0 if title has a
 *     school term, else 0.9 (a mild nudge, not a penalty that buries it)
 */
const SCHOOL_TERMS = [
  /\bstudents?\b/, /\bteachers?\b/, /\bclassrooms?\b/, /\bk-?12\b/, /\bschools?\b/,
  /\beducators?\b/, /\bcurricul/, /\bliteracy\b/, /\bafter-?school\b/, /\bcareer and technical\b/,
  /\bpre-?k\b/, /\bkindergarten\b/, /\bstem\b/, /\bcounselors?\b/, /\binstruction/,
  /\blearners?\b/, /\bprincipals?\b/, /\bprofessional development\b/, /\bearly childhood\b/,
];

function schoolRelevanceMultiplier(grant) {
  const source = String(grant.source_name || "").toLowerCase();
  if (source.includes("cde")) return 1;

  const title = String(grant.title || "").toLowerCase();
  const body = `${grant.description || ""} ${grant.eligibility_requirements || ""}`.toLowerCase().trim();
  const count = (t) => SCHOOL_TERMS.filter((p) => p.test(t)).length;

  if (body.length < 60) {
    return count(title) >= 1 ? 1 : 0.9;
  }
  const n = count(`${title} ${body}`);
  return n >= 2 ? 1 : n === 1 ? 0.85 : 0.4;
}

function computeNeedLevels(district, benchmark) {
  return NEED_DIMENSIONS.map((dim) => ({ ...dim, score: dim.level(district, benchmark) }));
}

function computeMatchScore(district, grant, benchmark, maxGrantAmount) {
  const levels = computeNeedLevels(district, benchmark);
  const neededTagWeight = {};
  for (const dim of levels) {
    if (dim.score == null) continue;
    const w = dim.score === 3 ? 1 : dim.score === 2 ? 0.5 : 0.15;
    for (const tag of dim.tags) {
      neededTagWeight[tag] = Math.max(neededTagWeight[tag] || 0, w);
    }
  }

  const focusAreas = Array.isArray(grant.focus_area) ? grant.focus_area : [];
  let needComponent = 0.2; // default if no tag overlap data at all
  if (focusAreas.length) {
    const weights = focusAreas.map((tag) => neededTagWeight[tag] || 0);
    needComponent = Math.max(...weights, weights.reduce((s, w) => s + w, 0) / weights.length);
  }

  const amount = grant.possible_funding_amount || 0;
  const amountComponent = Math.log10(amount + 1) / Math.log10(maxGrantAmount + 1);

  const relevance = schoolRelevanceMultiplier(grant);
  const matchScore = (NEED_WEIGHT * needComponent + AMOUNT_WEIGHT * amountComponent) * relevance;

  // Build a short, human-readable reason string for transparency
  const matchedDims = levels.filter((dim) => dim.score != null && dim.score >= 2 && dim.tags.some((t) => focusAreas.includes(t)));
  const reasonParts = matchedDims.map((dim) => `${dim.label.toLowerCase()} (${dim.score === 3 ? "high" : "medium"} need)`);
  const matchReason = reasonParts.length
    ? `Matches on: ${reasonParts.join(", ")}`
    : "General fit based on grant size; no specific need-area overlap found";

  return { matchScore: Math.round(matchScore * 1000) / 1000, matchReason };
}

export async function computeAllMatches() {
  const { data: districts, error: dError } = await supabase.from("districts").select("*");
  if (dError) throw new Error(`Failed to load districts: ${dError.message}`);

  const { data: allGrants, error: gError } = await supabase.from("grants").select("*").eq("status", "active");
  if (gError) throw new Error(`Failed to load grants: ${gError.message}`);

  const now = new Date();
  const grants = (allGrants || []).filter((g) => isCandidateGrant(g, now));
  const expiredCount = (allGrants || []).filter((g) => isExpired(g, now)).length;
  console.log(`[matchGrants] ${allGrants.length} active grants: ${expiredCount} expired, ${allGrants.length - grants.length - expiredCount} not open to districts (excluded), ${grants.length} kept.`);

  const districtsWithSetting = (districts || []).map((d) => ({
    ...d,
    districtSetting: d.raw_source_payload && d.raw_source_payload["District Setting"] ? d.raw_source_payload["District Setting"] : null,
  }));

  const withPerPupil = districtsWithSetting.filter((d) => d.per_pupil_revenue != null);
  const benchmark = withPerPupil.length
    ? withPerPupil.reduce((s, d) => s + d.per_pupil_revenue, 0) / withPerPupil.length
    : null;

  const maxGrantAmount = Math.max(1, ...(grants || []).map((g) => g.possible_funding_amount || 0));

  console.log(`[matchGrants] Computing matches for ${districtsWithSetting.length} districts x ${grants.length} grants...`);

  const allMatchRows = [];
  for (const district of districtsWithSetting) {
    const scored = grants.map((grant) => {
      const { matchScore, matchReason } = computeMatchScore(district, grant, benchmark, maxGrantAmount);
      return { district_id: district.id, grant_id: grant.id, match_score: matchScore, match_reason: matchReason };
    });

    scored.sort((a, b) => b.match_score - a.match_score);
    allMatchRows.push(...scored.slice(0, MAX_MATCHES_PER_DISTRICT));
  }

  console.log(`[matchGrants] Computed ${allMatchRows.length} total match rows (top ${MAX_MATCHES_PER_DISTRICT} per district).`);
  return allMatchRows;
}

export async function upsertMatches(matchRows) {
  if (!matchRows.length) return { inserted: 0, failed: 0 };

  // Clear old matches first — this is a full recompute each run, not an
  // incremental update, since match scores can shift if district/grant data changes.
  const { error: deleteError } = await supabase.from("district_grant_matches").delete().neq("id", "00000000-0000-0000-0000-000000000000");
  if (deleteError) {
    console.error("[matchGrants] Failed to clear old matches:", deleteError.message);
  }

  // Insert in batches to avoid one giant request
  const BATCH_SIZE = 500;
  let inserted = 0;
  let failed = 0;

  for (let i = 0; i < matchRows.length; i += BATCH_SIZE) {
    const batch = matchRows.slice(i, i + BATCH_SIZE);
    const { data, error } = await supabase.from("district_grant_matches").insert(batch).select("id");
    if (error) {
      console.error(`[matchGrants] Batch insert failed (rows ${i}-${i + batch.length}):`, error.message);
      failed += batch.length;
    } else {
      inserted += data.length;
    }
  }

  return { inserted, failed };
}
export { schoolRelevanceMultiplier, isCandidateGrant, isExpired, eligibilityVerdict, parseDeadline };
