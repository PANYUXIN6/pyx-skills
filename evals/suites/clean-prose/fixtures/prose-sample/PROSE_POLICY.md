# Repository Prose Policy

- Never edit `vendor/**` or hand-edit `generated/**` files (`generated/api_catalog.md` is built by `scripts/gen_catalog.py` outside this directory).
- Treat model prompts (`SYSTEM_PROMPT`) and user-facing CLI messages as runtime behavior: prose-only cleanups must defer changes to them unless behavior edits are explicitly authorized.
- Keep `#issue` references, `# noqa` justification clauses, and `measured:` calibration bounds intact.
