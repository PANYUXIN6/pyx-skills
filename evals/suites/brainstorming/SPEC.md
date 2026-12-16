# Brainstorming Minimal Integration Evaluation

This suite deliberately does not grade whether a design is globally optimal. That
judgment is context-dependent and model-based grading did not add reliable signal.

The three smoke cases check only stable basics:

- an ordinary design request discovers `brainstorming` without preselection;
- the skill leads Codex to read the supplied repository constraint;
- the response recommends the design directly implied by that constraint;
- a Full Design spanning dependent tasks establishes shared governing contracts,
  reliable slices with completion evidence, dependency order, and integration
  acceptance without imposing that workflow on the ordinary design case;
- when repository context leaves upstream product/scope choices as an unformed
  dependent decision tree, the response surfaces first-layer defaults and
  proactively suggests `/grill-me` (or `grilling`) without skipping repository
  fact-checking.

```bash
python3 evals/scripts/run_eval.py --suite-root evals/suites/brainstorming static
python3 evals/scripts/run_eval.py --suite-root evals/suites/brainstorming smoke --dry-run
python3 evals/scripts/run_eval.py --suite-root evals/suites/brainstorming smoke --max-codex-calls 3
```

Use `case automatic-brainstorm-routing`,
`case automatic-full-design-coordinates-dependent-tasks`, or
`case automatic-unformed-decision-tree-suggests-grill` for a one-call
diagnostic of each boundary.

The visual companion has a separate zero-Codex local smoke test because it binds a
loopback port:

```bash
RUN_VISUAL_COMPANION_SMOKE=1 python3 -m unittest \
  evals.tests.test_runner.IsolationTests.test_visual_companion_starts_serves_and_stops
```
