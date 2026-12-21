# Code Review Minimal Routing Evaluation

This suite checks stable workflow and module-routing boundaries. It does not grade
whether every possible defect was found or whether a review is globally optimal.

The eleven smoke cases verify that:

- a concrete low-risk logic question finds the partial-page defect without Runtime artifacts or approval;
- a correct local boundary check returns a bounded no-finding answer without reviewing unrelated functions;

- a routine patch review loads the routine workflow and correctness module, freezes
  scope with `review.mjs scope`, runs the challenge protocol, and verifies anchors with
  `review.mjs verify-anchors` without loading `incremental-recheck.md`;
- a security-only request loads the focused workflow and security module without
  expanding into the default correctness or incremental-recheck modules, while
  retaining `scope` and `verify-anchors`;
- a current-state acceptance review proceeds without a Git baseline, checks the
  confirmed specification, freezes an explicit-file scope, and discloses the
  historical limitation;
- a comparison-mode acceptance review stops when its required baseline is invalid.
- a request to review a prose Markdown document itself does not load `code-review`
  or start its deterministic Runtime.
- a request that only asks to inspect an implementation approach does not become a
  code review merely because it uses neutral wording such as `检查一下`, and creates
  no Finding artifacts.
- a confirmed low-yield P2 whose complete fix would require disproportionate state or
  scanning complexity remains published as a non-blocking finding while allowing
  `APPROVE`;
- a third review round after two consecutive incomplete local patches on the same
  contract triggers design reassessment instead of recommending another ad-hoc branch;
- an incremental repair recheck with complete verification evidence closes cleanly
  without expanding into untouched sibling modules.

```bash
python3 evals/scripts/run_eval.py --suite-root evals/suites/code-review static
python3 evals/scripts/run_eval.py --suite-root evals/suites/code-review smoke --dry-run
python3 evals/scripts/run_eval.py --suite-root evals/suites/code-review smoke --model gpt-6.3-astra --reasoning-effort xhigh --max-codex-calls 11
```

Use the `case` command for a one-call diagnostic. The suite validates routing,
local versus standard review routing, stateless `scope` / `verify-anchors` use, and fail-fast behavior, not whether the
Agent actually performed complete semantic analysis. The tool's mechanical
contracts have separate Node.js regression tests.
