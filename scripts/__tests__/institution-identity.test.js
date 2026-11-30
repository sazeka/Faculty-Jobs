import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildInstitutionResolver,
  isJobsOnlyRow,
  JOBS_ONLY_NOTE,
} from "../lib/institution-identity.js";
import { buildRelaxedLookupByName, relaxedInstitutionNameKey } from "../lib/ipeds.js";

const ipedsRows = [
  { name: "Feather River Community College District", unitid: 114433, aliases: ["Feather River College"] },
  { name: "Alexandria Technical & Community College", unitid: 172918, aliases: [] },
  { name: "San Jose City College", unitid: 122746, aliases: [] },
  { name: "Example University", unitid: 900001, aliases: [] },
];

function resolverFor(anchors) {
  return buildInstitutionResolver({
    anchors,
    ipedsByRelaxedName: buildRelaxedLookupByName(ipedsRows),
    nameKey: (v) => String(v || "").trim().toLowerCase(),
    relaxedKey: relaxedInstitutionNameKey,
  });
}

test("relaxed IPEDS key folds diacritics", () => {
  assert.equal(relaxedInstitutionNameKey("San José City College"), relaxedInstitutionNameKey("San Jose City College"));
});

test("new job-feed spellings resolve to the anchor holding the same UNITID", () => {
  const resolve = resolverFor([
    { name: "Feather River Community College District", unitid: 114433 },
    { name: "Alexandria Technical & Community College", unitid: 172918 },
    { name: "San Jose City College", unitid: 122746 },
  ]);
  assert.equal(resolve("Feather River College"), "Feather River Community College District");
  assert.equal(resolve("Alexandria Technical and Community College"), "Alexandria Technical & Community College");
  assert.equal(resolve("San José City College"), "San Jose City College");
  assert.equal(resolve("San Jose City College"), "San Jose City College");
});

test("stored master aliases resolve without IPEDS", () => {
  const resolve = resolverFor([
    { name: "Anoka-Ramsey Community College", unitid: 172963, aliases: ["Minnesota State (Coon Rapids)"] },
  ]);
  assert.equal(resolve("Minnesota State (Coon Rapids)"), "Anoka-Ramsey Community College");
});

test("ambiguous UNITIDs and unknown labels do not merge", () => {
  const resolve = resolverFor([
    { name: "Example University", unitid: 900001 },
    { name: "Example University - Branch Campus", unitid: 900001 },
  ]);
  assert.equal(resolve("The Example University"), null);
  assert.equal(resolve("Minnesota State (Somewhere New)"), null);
});

test("UNITID matches require an anchor with that UNITID", () => {
  const resolve = resolverFor([{ name: "Something Else", unitid: 1 }]);
  assert.equal(resolve("Feather River College"), null);
});

test("isJobsOnlyRow only flags uncurated rows", () => {
  assert.equal(isJobsOnlyRow({ name: "X", career_url: null, notes: JOBS_ONLY_NOTE }), true);
  assert.equal(isJobsOnlyRow({ name: "X", career_url: null, notes: null }), true);
  assert.equal(isJobsOnlyRow({ name: "X", career_url: "https://x.edu/jobs", notes: JOBS_ONLY_NOTE }), false);
  assert.equal(isJobsOnlyRow({ name: "X", coverage_source: "System", notes: JOBS_ONLY_NOTE }), false);
  assert.equal(isJobsOnlyRow({ name: "X", notes: "Manually reviewed." }), false);
});
