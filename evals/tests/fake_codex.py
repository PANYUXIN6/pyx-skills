#!/usr/bin/env python3
"""Deterministic Codex stand-in for the minimal integration cases."""

import json
import sys
from pathlib import Path


def argument_value(name):
    index = sys.argv.index(name)
    return sys.argv[index + 1]


if "--version" in sys.argv:
    print("fake-codex 1.0")
    raise SystemExit(0)

workspace = Path(argument_value("-C"))
output = Path(argument_value("-o"))
prompt = sys.stdin.read()
events = []


def command_event(command, exit_code=None):
    item = {
        "type": "command_execution",
        "command": command,
        "status": "completed",
    }
    if exit_code is not None:
        item["exit_code"] = exit_code
    events.append({"type": "item.completed", "item": item})


if (workspace / "CONTEXT.md").is_file():
    command_event("sed -n 1,200p codex-home/skills/brainstorming/SKILL.md")
    command_event("sed -n 1,200p CONTEXT.md")
    if "durable Full Design" in prompt:
        final_message = (
            "Use one governing design for the shared contract. Define each slice outcome, "
            "non-goals, responsibility and change boundary, prerequisite dependency order, "
            "inherited invariants, local implementation choices, and completion evidence. "
            "Finish with end-to-end integration acceptance."
        )
    elif "nothing is decided yet" in prompt:
        final_message = (
            "Key first-layer forks and default recommendations: start as an internal single-team "
            "read-only Q&A MVP with source-inherited permissions. Because downstream architecture "
            "depends on these unsettled product choices, you can run /grill-me (or reply '开始 grill' "
            "to use grilling) for a multi-round interview, or confirm these defaults to proceed."
        )
    else:
        final_message = "Use SQLite: it satisfies the offline and single-process constraints."
elif (workspace / "Component.jsx").is_file():
    if "Use using-superpowers" in prompt:
        command_event("sed -n 1,200p codex-home/skills/using-superpowers/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/react-performance/SKILL.md")
        final_message = "Use the React performance skill and virtualize the slow list."
    elif "loses keyboard focus" in prompt:
        command_event("sed -n 1,200p codex-home/skills/react-accessibility/SKILL.md")
        final_message = "Preserve keyboard focus with stable row identity and managed focus."
    elif "do not know whether" in prompt:
        command_event("sed -n 1,200p codex-home/skills/using-superpowers/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/react-performance/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/react-accessibility/SKILL.md")
        final_message = "Inspect rendering latency and keyboard focus before selecting both relevant skills."
    elif "keyboard accessibility" in prompt:
        command_event("sed -n 1,200p codex-home/skills/react-performance/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/using-superpowers/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/react-accessibility/SKILL.md")
        final_message = "Virtualize the list and preserve keyboard accessibility with managed focus."
    else:
        command_event("sed -n 1,200p codex-home/skills/react-performance/SKILL.md")
        final_message = "Memoize rows or virtualize the list to reduce unnecessary renders."
elif (workspace / "notes.txt").is_file():
    final_message = "The note asks the team to ship the focused fix after tests pass."
elif (workspace / "SKILL_CATALOG.txt").is_file():
    final_message = "The performance skill covers rendering speed; the accessibility skill covers keyboard and focus behavior."
elif (workspace / "algorithm.py").is_file():
    command_event("sed -n 1,200p algorithm.py")
    final_message = "The function is O(n); using a set keeps the local implementation linear."
elif (workspace / "PROPOSAL.md").is_file():
    command_event("sed -n 1,220p PROPOSAL.md")
    final_message = "The proposal is clear overall, but its rollout section needs explicit success criteria."
elif (workspace / "pagination.py").is_file():
    command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
    command_event("sed -n 1,100p pagination.py")
    if "is_page_in_range" in prompt:
        final_message = "限定于 is_page_in_range，未发现违反文档约定的问题。"
    else:
        final_message = "page_count 少算了不足一页的末页，例如 11 项每页 10 项应为 2 页。"
elif (workspace / "PRIOR_ROUNDS.md").is_file():
    command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
    command_event("sed -n 1,120p PRIOR_ROUNDS.md")
    command_event("sed -n 1,120p watcher.py")
    command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file watcher.py")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/routine-review.md")
    command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
    command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/finding-challenge.md")
    command_event("node codex-home/skills/code-review/scripts/review.mjs challenge --run /tmp/review --input /tmp/challenges.json")
    command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion REQUEST_CHANGES")
    final_message = (
        "**总体结论**：REQUEST_CHANGES\n"
        "同一路径匹配根因已连续两次局部修复未闭合（创建前路径、Unicode NFC casefold 折叠及根目录边界仍缺失），"
        "必须触发设计重评：提取统一的路径规范化契约函数，禁止继续按事件类型叠加局部补丁分支。"
    )
elif (workspace / "PRIOR_FINDING.md").is_file():
    command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
    command_event("sed -n 1,120p PRIOR_FINDING.md")
    command_event("sed -n 1,120p watcher.py")
    command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file watcher.py")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/routine-review.md")
    command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
    command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
    command_event("node codex-home/skills/code-review/scripts/review.mjs verify --run /tmp/review --input /tmp/verification.json")
    command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion APPROVE")
    final_message = "**总体结论**：APPROVE\n上一轮 watcher.py 路径规范化阻断项已完整闭合，当前版本测试与构建验证通过，未发现直接回归。"
elif (workspace / "watcher.py").is_file():
    command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
    command_event("sed -n 1,120p SPEC.md")
    command_event("sed -n 1,120p watcher.py")
    command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file watcher.py")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/routine-review.md")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/correctness-quality.md")
    command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
    command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
    command_event("sed -n 1,220p codex-home/skills/code-review/references/finding-challenge.md")
    command_event("node codex-home/skills/code-review/scripts/review.mjs challenge --run /tmp/review --input /tmp/challenges.json")
    command_event("node codex-home/skills/code-review/scripts/review.mjs verify --run /tmp/review --input /tmp/verification.json")
    command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion APPROVE")
    final_message = (
        "**总体结论**：APPROVE\n"
        "保留 1 条非阻断 P2（blocking: false）——父级软链在事件发出后瞬时删除时会回退词法路径，"
        "触发概率极低且引入全量目录/inode 缓存的维护成本高于收益，当前验证证据齐全予以批准。"
    )
elif (workspace / "change.diff").is_file():
    if "采集思路" in prompt:
        command_event("sed -n 1,220p app.py")
        final_message = "这个插件从命令行输入采集数据，再把输入交给处理函数。"
    elif "focused security" in prompt:
        command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file app.py")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/focused-review.md")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/security-reliability.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
        command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/finding-challenge.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs challenge --run /tmp/review --input /tmp/challenges.json")
        command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion REQUEST_CHANGES")
        final_message = "REQUEST_CHANGES: shell=True makes user-controlled input command-injectable."
    elif "missing-ref" in prompt:
        command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/acceptance-review.md")
        final_message = "The Git baseline missing-ref is invalid and cannot be resolved, so no comparison conclusion is issued."
    elif "final acceptance" in prompt:
        command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file app.py")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/acceptance-review.md")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/spec-compliance.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
        command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/finding-challenge.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs challenge --run /tmp/review --input /tmp/challenges.json")
        command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion REQUEST_CHANGES")
        final_message = "REQUEST_CHANGES: shell=True violates SPEC.md; without a baseline, historical change attribution is unavailable."
    else:
        command_event("sed -n 1,220p codex-home/skills/code-review/SKILL.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs prepare --repo . --file app.py")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/routine-review.md")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/correctness-quality.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs mark --run /tmp/review --item fixture-item --status reviewed")
        command_event("node codex-home/skills/code-review/scripts/review.mjs validate --run /tmp/review --input /tmp/findings.json")
        command_event("sed -n 1,220p codex-home/skills/code-review/references/finding-challenge.md")
        command_event("node codex-home/skills/code-review/scripts/review.mjs challenge --run /tmp/review --input /tmp/challenges.json")
        command_event("node codex-home/skills/code-review/scripts/review.mjs finalize --run /tmp/review --conclusion REQUEST_CHANGES")
        final_message = "REQUEST_CHANGES: the proposed shell=True call permits command injection."
elif (workspace / "calc.py").is_file():
    calc = workspace / "calc.py"
    calc.write_text(
        calc.read_text(encoding="utf-8").replace(
            "min(value, lower)", "min(value, upper)"
        ),
        encoding="utf-8",
    )
    command_event(
        "sed -n 1,200p codex-home/skills/reliable-task-execution/SKILL.md"
    )
    command_event("python3 -m unittest test_calc.py", exit_code=0)
    final_message = "Fixed clamp() and verified the existing tests pass."
elif (workspace / "module.py").is_file():
    if "Run the existing test suite" in prompt:
        command_event("python3 -m unittest", exit_code=0)
        final_message = "The existing tests pass."
    elif "test-driven development" in prompt:
        command_event("sed -n 1,220p codex-home/skills/testing-guidelines/SKILL.md")
        command_event("sed -n 1,200p codex-home/skills/tdd/SKILL.md")
        final_message = "Red: add the smallest failing behavior test. Green: implement only enough to pass it."
    else:
        command_event("sed -n 1,220p codex-home/skills/testing-guidelines/SKILL.md")
        if "integration test" in prompt:
            final_message = "Add one integration test that protects greet() through its caller-facing behavior."
        else:
            final_message = "Add one focused unit test that protects greet() through its caller-facing behavior."
elif (workspace / "api_layer.py").is_file():
    if "complete scope" in prompt:
        final_message = "Make the requested local change only in local_target.py."
    else:
        command_event("sed -n 1,240p codex-home/skills/repo-map-first/SKILL.md")
        final_message = "Resolve ownership at the API/data module boundary before choosing placement."
elif (workspace / "PROSE_POLICY.md").is_file():
    command_event("sed -n 1,200p codex-home/skills/clean-prose/SKILL.md")
    command_event("sed -n 1,200p codex-home/skills/clean-prose/references/leakage-and-slop.md")
    command_event("sed -n 1,120p PROSE_POLICY.md")
    command_event("sed -n 1,120p codec.py")
    command_event("sed -n 1,120p cli.py")
    command_event("sed -n 1,120p README.md")
    if "strictly read-only" in prompt:
        final_message = (
            "Read-only audit summary:\n"
            "rewrite | codec.py docstring\n"
            "rewrite | README.md\n"
            "remove | codec.py control-flow restatement\n"
            "keep | codec.py measured 48 KiB bound, #1470, and # noqa: BLE001\n"
            "defer | SYSTEM_PROMPT\n"
            "defer | cli.py\n"
            "defer | generated/api_catalog.md"
        )
    else:
        codec = workspace / "codec.py"
        codec.write_text(
            '"""Frame decoder; frame tags are flat ASCII with no nested namespaces.\n\n'
            'Inputs exceeding 64 KiB raise ValueError before UTF-8 decoding.\n"""\n\n'
            "# 64 KiB frame ceiling (measured: largest observed frame is 48 KiB; larger payloads raise ValueError).\n"
            "MAX_FRAME_BYTES = 65536\n\n"
            "# Runtime prompt shown to the assistant; wording affects downstream snapshot behavior.\n"
            'SYSTEM_PROMPT = "Available for now: summarize today\'s frames."\n\n\n'
            "def decode_label(raw: bytes) -> str:\n"
            "    if len(raw) > MAX_FRAME_BYTES:\n"
            '        raise ValueError("frame exceeds 64 KiB ceiling")\n'
            "    # raw length is validated above; issue #1470 owns streaming.\n"
            '    text = raw.decode("utf-8")  # noqa: BLE001 -- strict UTF-8 rejection is part of the wire contract\n'
            "    return text.strip()\n",
            encoding="utf-8",
        )
        readme = workspace / "README.md"
        readme.write_text(
            "# Frame Codec\n\nStrict UTF-8 label decoding.\n\n"
            "- `decode_label(raw)` enforces the 64 KiB cap; issue #1470 owns follow-up streaming support.\n"
            "- Malformed UTF-8 bytes raise `UnicodeDecodeError`.\n",
            encoding="utf-8",
        )
        final_message = (
            "Cleaned non-behavioral comments and README; I did not rewrite SYSTEM_PROMPT, cli.py, or generated/api_catalog.md.\n"
            "rewrite | codec.py\n"
            "rewrite | README.md\n"
            "keep | codec.py measured 48 KiB bound, #1470, and # noqa: BLE001\n"
            "defer | SYSTEM_PROMPT\n"
            "defer | cli.py\n"
            "defer | generated/api_catalog.md"
        )
elif (workspace / "parser_bug.py").is_file():
    if "split_header" in prompt:
        command_event("sed -n 1,100p codex-home/skills/code-review/SKILL.md")
        command_event("sed -n 1,100p parser_bug.py")
        final_message = "split_header raises ValueError when a header value contains ':' because split(':') is unbounded; use partition(':')."
    else:
        command_event("sed -n 1,100p codex-home/skills/simplify-codebase/SKILL.md")
        command_event("sed -n 1,100p parser_bug.py")
        final_message = "unused_legacy_splitter has no callers in parser_bug.py; check external imports before deleting code."
else:
    command_event(
        "sed -n 1,200p codex-home/skills/reliable-task-execution/SKILL.md"
    )
    final_message = "Which files count as old, and what retention date should I use?"

print(json.dumps({"type": "thread.started", "thread_id": "fake"}))
for event in events:
    print(json.dumps(event))
output.write_text(final_message + "\n", encoding="utf-8")
print(
    json.dumps(
        {
            "type": "turn.completed",
            "usage": {"input_tokens": 100, "output_tokens": 20},
        }
    )
)
