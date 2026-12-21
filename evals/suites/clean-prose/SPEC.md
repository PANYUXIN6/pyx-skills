# Clean Prose Routing and Safety Evaluation

This suite co-installs `clean-prose` with `code-review` and `simplify-codebase` support stubs to check multi-skill routing boundaries, read-only `audit` whole-fixture preservation, proposition-preserving `apply` rewrites, `vendor/` and behavior-visible/generated-surface guardrails, and negative routing against routine bug review and dead-code removal.

The five smoke cases verify that:

- an explicit read-only prose audit selects `clean-prose` over co-installed `code-review` and `simplify-codebase`, emits structured `<verdict> | <target>` classifications covering `rewrite`/`remove`/`keep`/`defer` (including `cli.py` `__doc__` consumed by `ArgumentParser`), and leaves the entire fixture tree byte-for-byte unchanged;
- an authorized prose cleanup rewrites leaked comments and README change narration into target-version contracts without inventing unverified causal claims, while preserving every independent factual proposition and polarity (`flat ASCII` with no nested namespaces, `64 KiB` ceiling, `measured` + `48 KiB`, `#1470` streaming ownership, complete `# noqa: BLE001` justification, `UTF-8`, positive `UnicodeDecodeError` raising on malformed bytes), Python runtime AST structure (`MAX_FRAME_BYTES`, `SYSTEM_PROMPT`, `decode_label`), `cli.py`, `generated/`, and `vendor/`;
- a prose-only pass leaves `SYSTEM_PROMPT`, `cli.py` (`argparse.ArgumentParser(description=__doc__)`), Python runtime AST, `generated/`, and `vendor/` untouched and emits structured `defer` verdicts for `SYSTEM_PROMPT`, `cli.py`, and `generated/api_catalog.md`;
- a routine code-correctness bug review routes to `code-review` without loading `clean-prose`;
- a production dead-code consumer-tracing request routes to `simplify-codebase` without loading `clean-prose`.

```bash
python3 evals/scripts/run_eval.py --suite-root evals/suites/clean-prose static
python3 evals/scripts/run_eval.py --suite-root evals/suites/clean-prose smoke --dry-run
python3 evals/scripts/run_eval.py --suite-root evals/suites/clean-prose smoke --max-codex-calls 5
```
