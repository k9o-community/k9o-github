/**
 * The manifest against the signer's own validator. The validator lives in the framework repository; point
 * K9O_MANIFEST_VALIDATOR at its `validate.ts` (the module that exports `validateManifest`) to run this. Without it the test is skipped.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
const PROTECTED = ["workflow_dispatch_enabled", "outbound_api_rate_limit_per_minute", "enabled_event_types"] as const;

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.value?.requires).toBeDefined();
    expect(r.value?.install_config).toBeDefined();
    const emitted = (r.value?.install_config ?? []) as Array<{ key: string; protected?: boolean }>;
    for (const k of PROTECTED) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
  });

  test("the three settings that guard a control are protected, so a change needs a fresh step-up", () => {
    for (const k of PROTECTED) expect([k, (manifest.install_config ?? []).find((c) => c.key === k)?.protected]).toEqual([k, true]);
    expect((manifest.install_config ?? []).map((c) => c.key).sort()).toEqual([...PROTECTED].sort());
  });

  test("the install settings avoid the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of manifest.install_config ?? []) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("the declared defaults are the spec's", () => {
    const by = Object.fromEntries((manifest.install_config ?? []).map((c) => [c.key, c]));
    expect(by["workflow_dispatch_enabled"]?.default).toBe(false);
    expect(by["enabled_event_types"]?.default).toEqual(["push", "pull_request", "issues", "release"]);
    expect(by["outbound_api_rate_limit_per_minute"]).toMatchObject({ default: 60, sentinels: [-1] });
  });

  test("the held and platform flags are not declared", () => {
    const keys = JSON.stringify(manifest.install_config ?? []) + JSON.stringify((manifest as { feature_flags?: unknown }).feature_flags ?? []);
    for (const k of ["backfill_max_days_lookback", "max_github_orgs_per_project", "mc_outbound_api_enabled", "mc_merge_pr_threshold_branch_pattern", "custody_mode_mandatory", "transparency_anchor_emit_enabled", "legacy_sha1_signature_acceptance_enabled"]) expect(keys).not.toContain(k);
  });
});
