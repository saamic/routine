---
name: routine-sync
description: Reconcile the Routine app (morning/night routine; iPhone and Mac apps built from index.html) with its source Evernote notes after the user edits those notes informally. Re-reads each linked note, maps sections to app content constants, preserves the app-specific nuances (omissions, intro line, reorders, per-leg stretches, timers), then compile-checks, commits, pushes, and rebuilds the iPhone and Mac apps. Use whenever the user says their Psychohabitual optimization note, Project Bend/Extend/Mend note, self-organization/priorities notes, or routine content changed and the app should follow.
---

# Routine app ↔ Evernote sync

The **Routine** app mirrors specific sections of the user's Evernote notes. When the
user changes those notes, run this skill to reconcile the app content to match.

- **Repo / folder:** `/Users/saam/Code/routine` (git remote `saamic/routine`)
- **Builds:** the iPhone app (`native/`) and the Mac app (`desktop/`). There is no website any more:
  GitHub Pages is turned off, so a push to `main` publishes nothing by itself.
- **Structure:** a single `index.html` — inline React compiled in-browser by Babel.
  All routine content lives in JS **constants** near the top of the `<script type="text/babel">` block.
- **Evernote account for deep links:** `EN_UID = 27366594`, `EN_SHARD = s222`.

## Source-of-truth map (Evernote section → app constant)

### Note: "Psychohabitual optimization" — GUID `69829404-4ba0-4f2f-a945-f32c1f07eff9`
- **"After waking"** list → `MORNING_STEPS`.
  - NUANCE: the opening-page headline is a fixed **`INTRO_HEADLINE = "Clear your mind"`** (same
    for morning AND night) — NOT taken from the note. The note's old first bullet ("Do not rush,
    think slowly and deliberately, and do things one at a time") is no longer surfaced anywhere.
  - NUANCE — **step order is app-specific**: "Open blinds to let in natural light" is forced to
    **step 1**, and `PSYCHO_STEP` (the adjustments panel) is **step 2**. Preserve this regardless
    of the note's ordering.
  - NUANCE: the note bullet **"Do not aimlessly scroll media in bed" is intentionally
    OMITTED** from the app (still present in the note; do not add it back).
  - NUANCE: **"Meditate"** step label is shortened (note may say "Meditate for 5m" / similar);
    the app shows just **"Meditate"** and offers a duration picker (see "Not from a note").
  - NUANCE: **"Do isometric pull-up hold (left biceps — underhand grip, ≈30–45s, a few
    rounds)"** exists in BOTH the note and the app (it was added to the note, after "Do neck training").
  - Otherwise keep step text **verbatim** from the note.
- **"Night"** list → `NIGHT_STEPS` (verbatim; the note's "Shower(<= every 3 days)/rinse
  (<= every 2 days)" is normalized to "Shower (≤ every 3 days) / rinse (≤ every 2 days)").
- **"Psychohabitual adjustments to keep in mind"** section (the top h1) → `PSYCHO`
  (nested `{t, c}` array, nesting preserved **verbatim**). Rendered as **step 2** (after
  "Open blinds"), sentinel step label `PSYCHO_STEP`.

### Note: "Project Bend, Extend, and Mend" — GUID `3075cb0e-6a21-4c3e-8173-25c1baa1f105`
- **"Mobility circuit"** → `MOBILITY` (shown on the "Do mobility training" step, reused
  for the night "Mobility training" step).
  - Sections: **Rollouts** (6 items, no timers), **Dynamic movements** (6, no timers),
    **Stretches** (timers).
  - Stretch timers use hold options **`HOLDS = [35, 95]`** seconds.
  - NUANCE — per-leg stretches (`sides: true`, two L/R checkboxes): **Half kneeling
    stretch, Couch stretch, Glute stretch / pigeon stretch, Put foot on wall and then take off.**
    Single (`sides: false`): **Elephant walk, Split stretch, Butterfly stretch.**
  - NUANCE — **Split stretch is 3rd** in the Stretches list (app AND note were reordered to match).
  - The note also has a tendon-training reference (Jeremy Ethier, "It's Weird, But It
    Re-Builds Your Tendons In 30 Days") in its References list — reference only, not app content.

### Deep links (open native apps)
- **Self-organization** step → latest self-organization note. RULE: pick the **most
  recently updated** note whose title matches `Y## Q# self-organization`
  (currently "Y32 Q1 self-organization", GUID `5ab1aac9-1483-0510-804b-9d36b34d5b28`).
  Update `DEEPLINKS.selforg` if a newer quarter appears.
- **Priorities** step → **"Priorities"** note, GUID `96537671-bc0b-ab2d-fb94-c1246eff009b`
  (NOT the old "Life priorities" note).
- **To-do** step → `todoist://today`.
- Link format: `evernote:///view/${EN_UID}/${EN_SHARD}/${guid}/${guid}/`.

### Not from a note (app-specific behavior — keep when syncing)
- **Opening button** `MANTRA` is per-mode: morning `"Keep calm, analyze, and optimize"`,
  night `"Relax"`. It morphs into the "Done" button on the first step.
- **Timers** via `hasStepTimer()` (matches "meditate" / "joint rollout"):
  - **Meditate** → `<StepTimer presets={[1,5,10]} custom />` — chevrons cycle 1/5/10 min plus a
    **custom** slot (+/- sets the custom minutes); chevrons fade out once running.
  - **Walk, joint rollout** → `<StepTimer presets={[5]} />` (plain 5-minute timer, no picker).
- **Daily reset:** progress is keyed by `routineDay()` and rolls over at **1 PM**
  (`RESET_HOUR = 13`) — each morning starts fresh; a same-day reopen resumes.
- **Stopwatch + breakdown:** `times` state accumulates active seconds per step; the running total
  shows top-right on each step (the theme toggle only appears on the intro). The done screen
  overlays a scrollable **per-step time breakdown** on the day's scene.
- **Neck training:** the "Do neck training" step has **no checklist yet** — no Evernote
  source was found. If the user provides neck exercises, add a checklist like `MobilityChecklist`
  (note per-side / timed as they specify) and record the source note here.

## Sync procedure
1. **Fetch** each relevant note via the Evernote MCP `get_note` (by GUID above).
2. **Diff** each mapped section against its app constant. **Preserve every NUANCE above**
   (the intro-line move, the "aimlessly scroll" omission, the isometric-hold step,
   Split-stretch single + 3rd, per-leg `sides`, stretch-only timers, deeplink selection rule).
3. **Edit** the constants in `index.html`.
4. **Compile-check** (must pass before committing):
   ```bash
   cd /Users/saam/Code/routine
   node -e 'const fs=require("fs");const m=fs.readFileSync("index.html","utf8").match(/<script type="text\/babel"[^>]*>([\s\S]*?)<\/script>/);fs.writeFileSync("/tmp/routine.jsx",m[1]);'
   # in a dir with @babel/standalone installed:
   node -e 'const b=require("@babel/standalone");b.transform(require("fs").readFileSync("/tmp/routine.jsx","utf8"),{presets:["react"]});console.log("ok")'
   ```
5. **Commit + push** to `main`.
6. **Rebuild the apps** on the Mac:
   - iPhone: `native/scripts/resign-ios.sh --force`, with `ROUTINE_DEVICE_ID` and `ROUTINE_TEAM_ID`
     set (they're in `~/Library/LaunchAgents/co.gatho.routine.resign.plist`).
   - Mac: `cd desktop && npm run dist:mac`, then open `dist/mac-arm64/Routine.app`.
7. **Adversarial check (recommended):** launch a subagent that independently re-reads the
   source notes via the Evernote MCP and reproduces the mapped sections, then diffs against
   the app constants and reports any mismatch. Treat any diff not explained by a documented
   NUANCE as a bug to fix.

## Verbatim policy
App step/section text must match the note wording **exactly**, except the documented
nuances. When unsure, quote the note rather than paraphrasing.
