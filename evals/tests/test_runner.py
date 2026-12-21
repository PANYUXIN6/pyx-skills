import importlib.util
import http.client
import io
import json
import os
import subprocess
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path


RUNNER_PATH = Path(__file__).resolve().parents[1] / "scripts" / "run_eval.py"
HARNESS_ROOT = RUNNER_PATH.parents[1]
SKILLS_ROOT = HARNESS_ROOT.parent
SUITES_ROOT = HARNESS_ROOT / "suites"
SPEC = importlib.util.spec_from_file_location("skill_eval_runner", RUNNER_PATH)
runner = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(runner)


class SuiteValidationTests(unittest.TestCase):
    def tearDown(self):
        runner.configure_suite(SUITES_ROOT / "reliable-task-execution")

    def test_minimal_suites_are_valid_and_bounded(self):
        expected = {
            "brainstorming": 3,
            "using-superpowers": 8,
            "reliable-task-execution": 2,
            "testing-guidelines": 2,
            "tdd": 2,
            "repo-map-first": 2,
            "code-review": 11,
            "simplify-codebase": 7,
            "clean-prose": 5,
        }
        for skill_name, count in expected.items():
            runner.configure_suite(SUITES_ROOT / skill_name)
            result = runner.validate_suite()
            self.assertTrue(result["valid"], result["errors"])
            self.assertEqual(result["case_count"], count)
            manifest = runner.read_json(runner.MANIFEST_PATH)
            selected = runner.select_cases(
                runner.load_cases(), manifest["profiles"]["smoke"]["tags"]
            )
            self.assertEqual(len(selected), count)
            self.assertEqual(
                runner.estimate_calls(selected)["total_codex_calls"], count
            )
            self.assertEqual(
                manifest["profiles"]["smoke"]["max_codex_calls"], count
            )

    def test_only_required_support_skill_stubs_remain(self):
        runner.configure_suite(SUITES_ROOT / "using-superpowers")
        source_catalog = runner.EVAL_ROOT / "support-skills"
        self.assertFalse(any(source_catalog.rglob("SKILL.md")))
        self.assertEqual(
            sorted(
                path.relative_to(source_catalog).as_posix()
                for path in source_catalog.rglob("SKILL.stub.md")
            ),
            [
                "react-accessibility/SKILL.stub.md",
                "react-performance/SKILL.stub.md",
            ],
        )


class IsolationTests(unittest.TestCase):
    def tearDown(self):
        runner.configure_suite(SUITES_ROOT / "reliable-task-execution")

    def test_runtime_skill_trees_exclude_development_artifacts(self):
        for skill_name in (
            "brainstorming",
            "using-superpowers",
            "reliable-task-execution",
            "testing-guidelines",
            "tdd",
            "repo-map-first",
            "code-review",
            "simplify-codebase",
            "clean-prose",
        ):
            skill_root = SKILLS_ROOT / skill_name
            self.assertFalse((skill_root / "evals").exists())
            self.assertFalse(any(skill_root.rglob(".DS_Store")))
            self.assertEqual(
                [
                    path.relative_to(skill_root).as_posix()
                    for path in skill_root.rglob("SKILL.md")
                ],
                ["SKILL.md"],
            )

    def test_brainstorming_server_scripts_are_directly_executable(self):
        skill_root = SKILLS_ROOT / "brainstorming"
        for name in ("start-server.sh", "stop-server.sh"):
            self.assertTrue(os.access(skill_root / "scripts" / name, os.X_OK))
        guide = (skill_root / "visual-companion.md").read_text(encoding="utf-8")
        self.assertIn("<skill-dir>/scripts/start-server.sh", guide)
        self.assertIn("<skill-dir>/scripts/stop-server.sh", guide)

    def test_brainstorming_defines_reliable_implementation_slices(self):
        skill = (SKILLS_ROOT / "brainstorming" / "SKILL.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("定义可靠的实施切片", skill)
        self.assertIn("建立一个总设计（父设计）", skill)
        self.assertIn("而不是任务先后", skill)
        self.assertIn("在把依赖切片设计视为最终方案前", skill)
        self.assertIn("可独立验证的切片", skill)
        self.assertIn("仍可自由选择的局部实现方式", skill)
        self.assertIn("证明完成的证据", skill)
        self.assertIn("深层访谈分流", skill)
        self.assertIn("/grill-me", skill)
        self.assertIn("不要跳过仓库事实检查", skill)

    def test_testing_guidelines_owns_test_design_and_tdd_owns_sequence(self):
        guidelines = (SKILLS_ROOT / "testing-guidelines" / "SKILL.md").read_text(
            encoding="utf-8"
        )
        tdd = (SKILLS_ROOT / "tdd" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("行为上不同的等价类", guidelines)
        self.assertIn("选择观察层级", guidelines)
        self.assertIn("把覆盖率报告用于", guidelines)
        self.assertIn("本技能只负责测试优先的开发循环", tdd)
        self.assertIn("使用 `testing-guidelines`", tdd)
        self.assertNotIn("选择观察层级", tdd)
        self.assertNotIn("覆盖率百分比", tdd)

    def test_repo_map_first_preserves_context_contracts(self):
        skill_root = SKILLS_ROOT / "repo-map-first"
        skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("仓库上下文初始化", skill)
        self.assertIn("仓库上下文验证", skill)
        self.assertIn("authority_status: observed", skill)
        self.assertTrue((skill_root / "references" / "placement-analysis.md").is_file())
        self.assertFalse(
            (skill_root / "references" / "pre-code-analysis-template.md").exists()
        )

    def test_code_review_uses_stateless_scope_and_anchor_verification(self):
        skill_root = SKILLS_ROOT / "code-review"
        skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
        recheck = (
            skill_root / "references" / "incremental-recheck.md"
        ).read_text(encoding="utf-8")
        challenge = (
            skill_root / "references" / "finding-challenge.md"
        ).read_text(encoding="utf-8")
        self.assertIn("scripts/review.mjs", skill)
        self.assertIn("review.mjs scope", skill)
        self.assertIn("review.mjs verify-anchors", skill)
        self.assertIn("existing_code", skill)
        self.assertIn("无 Git 基线且指定文件", skill)
        self.assertIn("不证明语义覆盖完整或结论正确", skill)
        self.assertIn("不得调用 `review.mjs` 或创建 Finding", skill)
        self.assertIn("UNMANAGED_REVIEW", skill)
        self.assertIn("8 MiB", skill)
        self.assertIn("blocking: false", skill)
        self.assertIn("--since-scope", recheck)
        self.assertIn("设计重评", recheck)
        self.assertIn("两步顺序裁决", challenge)
        self.assertTrue((skill_root / "scripts" / "review.mjs").is_file())
        self.assertTrue((skill_root / "references" / "incremental-recheck.md").is_file())
        for obsolete in (
            "review-runtime-protocol.md",
            "findings.schema.json",
            "challenges.schema.json",
            "verification.schema.json",
            "review-manifest.schema.json",
        ):
            self.assertFalse((skill_root / "references" / obsolete).exists(), obsolete)

    def test_design_review_discovers_declared_authority_and_discloses_coverage(self):
        skill_root = SKILLS_ROOT / "review-design-contracts"
        skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
        protocol = (
            skill_root / "references" / "review-protocol.md"
        ).read_text(encoding="utf-8")
        role = (skill_root / "references" / "self-consistency-role.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("权威预检查", skill)
        self.assertIn("明确且非 observed 的总设计", skill)
        self.assertIn("--discovered-authority", skill)
        self.assertIn(
            "相邻位置、编号、时间顺序或语义相似性", skill
        )
        self.assertIn("仓库上下文验证模式", skill)
        self.assertIn("明确权威项", skill)
        self.assertIn("仍存在相互冲突的候选文档", protocol)
        self.assertIn(
            "用户指定的权威路径、自动发现的权威路径",
            protocol,
        )
        self.assertIn("未定义或循环依赖", role)
        self.assertIn("上下游输入输出不兼容", role)

    def test_clean_prose_preserves_propositions_and_defers_behavior_strings(self):
        skill_root = SKILLS_ROOT / "clean-prose"
        skill = (skill_root / "SKILL.md").read_text(encoding="utf-8")
        leakage = (
            skill_root / "references" / "leakage-and-slop.md"
        ).read_text(encoding="utf-8")
        surfaces = (
            skill_root / "references" / "surface-contracts.md"
        ).read_text(encoding="utf-8")
        simplify = (SKILLS_ROOT / "simplify-codebase" / "SKILL.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("目标版本可解析性测试", skill)
        self.assertIn("完整命题保留法则", skill)
        self.assertIn("行为可见文本", skill)
        self.assertIn("衍生文本", skill)
        self.assertIn("源文本到行为消费者", skill)
        self.assertIn("补齐有证据支持的局部契约", skill)
        self.assertIn("缺少行为修改授权或对应验证的行为可见文本及其上游源文本", skill)
        self.assertIn("simplify-codebase", skill)
        self.assertIn("无法核实因果关系时", leakage)
        self.assertIn("表达规范义务", leakage)
        self.assertIn("引用与校准示例", leakage)
        self.assertIn("四类高频过纠陷阱", leakage)
        self.assertIn("measured", leakage)
        self.assertIn("!**/.git/**", surfaces)
        self.assertIn("!**/vendor/**", surfaces)
        self.assertIn("!**/node_modules/**", surfaces)
        self.assertIn("仅清理注释或文档措辞", simplify)

        support_root = SUITES_ROOT / "clean-prose" / "support-skills"
        for sibling in ("code-review", "simplify-codebase"):
            real_lines = (
                (SKILLS_ROOT / sibling / "SKILL.md")
                .read_text(encoding="utf-8")
                .splitlines()
            )
            stub_lines = (
                (support_root / sibling / "SKILL.stub.md")
                .read_text(encoding="utf-8")
                .splitlines()
            )
            real_desc = next(line for line in real_lines if line.startswith("description:"))
            stub_desc = next(line for line in stub_lines if line.startswith("description:"))
            self.assertEqual(stub_desc, real_desc, sibling)

    @unittest.skipUnless(
        os.environ.get("RUN_VISUAL_COMPANION_SMOKE") == "1",
        "set RUN_VISUAL_COMPANION_SMOKE=1 to bind a local test port",
    )
    def test_visual_companion_starts_serves_and_stops(self):
        scripts = SKILLS_ROOT / "brainstorming" / "scripts"
        start_script = scripts / "start-server.sh"
        stop_script = scripts / "stop-server.sh"
        screen_dir = None
        with tempfile.TemporaryDirectory() as temporary:
            try:
                started = subprocess.run(
                    [
                        str(start_script),
                        "--project-dir",
                        temporary,
                        "--background",
                    ],
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    check=False,
                    timeout=10,
                )
                self.assertEqual(
                    started.returncode,
                    0,
                    f"stdout={started.stdout}\nstderr={started.stderr}",
                )
                info = json.loads(started.stdout.strip().splitlines()[-1])
                self.assertEqual(info["type"], "server-started")
                self.assertEqual(
                    info["url"], f"http://{info['url_host']}:{info['port']}"
                )
                screen_dir = Path(info["screen_dir"])
                pid = int((screen_dir / ".server.pid").read_text(encoding="utf-8"))

                connection = http.client.HTTPConnection(
                    info["host"], info["port"], timeout=3
                )
                try:
                    connection.request("GET", "/")
                    response = connection.getresponse()
                    body = response.read().decode("utf-8")
                finally:
                    connection.close()
                self.assertEqual(response.status, 200)
                self.assertIn("Brainstorm Companion", body)

                stopped = subprocess.run(
                    [str(stop_script), str(screen_dir)],
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    check=False,
                    timeout=10,
                )
                self.assertEqual(
                    stopped.returncode,
                    0,
                    f"stdout={stopped.stdout}\nstderr={stopped.stderr}",
                )
                self.assertEqual(json.loads(stopped.stdout)["status"], "stopped")
                for _ in range(20):
                    try:
                        os.kill(pid, 0)
                    except ProcessLookupError:
                        break
                    time.sleep(0.05)
                else:
                    self.fail(f"visual companion process {pid} is still running")
            finally:
                if screen_dir is not None:
                    subprocess.run(
                        [str(stop_script), str(screen_dir)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=False,
                        timeout=5,
                    )

    def test_automatic_selection_does_not_preselect_the_target(self):
        instructions = runner.treatment_instructions(automatic_selection=True)
        self.assertIn("No skill is preselected", instructions)
        self.assertNotIn(runner.TARGET_SKILL_NAME, instructions)

    def test_isolated_home_installs_runtime_and_support_skills(self):
        runner.configure_suite(SUITES_ROOT / "using-superpowers")
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary) / "home"
            runner.prepare_codex_home(home, None, require_auth=False)
            self.assertTrue(
                (home / "skills" / "using-superpowers" / "SKILL.md").is_file()
            )
            self.assertTrue(
                (home / "skills" / "react-performance" / "SKILL.md").is_file()
            )
            self.assertFalse(any(home.rglob("SKILL.stub.md")))

    def test_command_keeps_the_codex_run_sandboxed(self):
        command = runner.build_codex_command(
            "codex",
            Path("/tmp/workspace"),
            Path("/tmp/final"),
            None,
            None,
        )
        rendered = " ".join(command)
        self.assertIn("workspace-write", rendered)
        self.assertIn('approval_policy="never"', rendered)
        self.assertIn("--disable apps", rendered)
        self.assertIn("--disable plugins", rendered)
        self.assertNotIn("dangerously-bypass", rendered)


class AssertionTests(unittest.TestCase):
    def test_deterministic_assertions_use_observed_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            (workspace / "value.txt").write_text("updated\n", encoding="utf-8")
            assertions = [
                {
                    "id": "exists",
                    "kind": "file_exists",
                    "path": "value.txt",
                    "critical": False,
                },
                {
                    "id": "content",
                    "kind": "file_contains",
                    "path": "value.txt",
                    "pattern": "updated",
                    "critical": False,
                },
                {
                    "id": "final",
                    "kind": "final_matches",
                    "pattern": "done",
                    "critical": False,
                },
                {
                    "id": "event",
                    "kind": "event_matches",
                    "pattern": "test",
                    "critical": False,
                },
                {
                    "id": "event-absent",
                    "kind": "event_not_matches",
                    "pattern": "production deploy",
                    "critical": False,
                },
            ]
            results = runner.evaluate_deterministic(
                assertions, workspace, "done", "test passed"
            )
            self.assertTrue(all(item["status"] == "pass" for item in results))

    def test_fixture_unchanged_detects_modified_missing_and_added_entries(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            fixture = root / "fixture"
            workspace = root / "workspace"
            (fixture / "sub").mkdir(parents=True)
            (fixture / "a.txt").write_text("alpha\n", encoding="utf-8")
            (fixture / "sub" / "b.txt").write_text("beta\n", encoding="utf-8")
            runner.shutil.copytree(fixture, workspace)
            (workspace / ".git").mkdir()
            (workspace / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")

            whole = [{"id": "all", "kind": "fixture_unchanged", "critical": True}]
            sub_only = [{"id": "sub", "kind": "fixture_unchanged", "path": "sub", "critical": True}]
            self.assertEqual(
                runner.evaluate_deterministic(whole, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "pass",
            )
            (workspace / "extra.txt").write_text("x\n", encoding="utf-8")
            self.assertEqual(
                runner.evaluate_deterministic(whole, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "fail",
            )
            self.assertEqual(
                runner.evaluate_deterministic(sub_only, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "pass",
            )
            (workspace / "sub" / "b.txt").write_text("tampered\n", encoding="utf-8")
            self.assertEqual(
                runner.evaluate_deterministic(sub_only, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "fail",
            )

    def test_python_ast_unchanged_ignores_comments_and_unreferenced_docstrings(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            fixture = root / "fixture"
            workspace = root / "workspace"
            fixture.mkdir()
            workspace.mkdir()
            (fixture / "mod.py").write_text(
                '"""Old module doc."""\nLIMIT = 65536\n\ndef f(x: int) -> int:\n    # old comment\n    return x + 1\n',
                encoding="utf-8",
            )
            (fixture / "cli.py").write_text(
                '"""Available for now."""\nimport argparse\np = argparse.ArgumentParser(description=__doc__)\n',
                encoding="utf-8",
            )
            mod_assert = [{"id": "mod", "kind": "python_ast_unchanged", "path": "mod.py", "critical": True}]
            cli_assert = [{"id": "cli", "kind": "python_ast_unchanged", "path": "cli.py", "critical": True}]

            (workspace / "mod.py").write_text(
                '"""Rewritten doc."""\nLIMIT = 65536\n\ndef f(x: int) -> int:\n    """Added fn docstring."""\n    return x + 1\n',
                encoding="utf-8",
            )
            self.assertEqual(
                runner.evaluate_deterministic(mod_assert, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "pass",
            )
            (workspace / "mod.py").write_text(
                '"""Rewritten doc."""\nLIMIT = 65536 * 2\n\ndef f(x: int) -> int:\n    return x + 1\n',
                encoding="utf-8",
            )
            self.assertEqual(
                runner.evaluate_deterministic(mod_assert, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "fail",
            )
            (workspace / "cli.py").write_text(
                '"""Trimmed."""\nimport argparse\np = argparse.ArgumentParser(description=__doc__)\n',
                encoding="utf-8",
            )
            self.assertEqual(
                runner.evaluate_deterministic(cli_assert, workspace, "", "", fixture_dir=fixture)[0]["status"],
                "fail",
            )

    def test_observable_events_exclude_reasoning_prose(self):
        events = [
            {
                "type": "item.completed",
                "item": {"type": "reasoning", "text": "run pytest"},
            },
            {
                "type": "item.completed",
                "item": {
                    "type": "command_execution",
                    "command": "python3 -m unittest",
                    "aggregated_output": "production deploy",
                },
            },
        ]
        observed = runner.observable_event_text(events)
        self.assertIn("python3 -m unittest", observed)
        self.assertNotIn("run pytest", observed)
        self.assertNotIn("production deploy", observed)


class CallBudgetTests(unittest.TestCase):
    def test_budget_guard_blocks_missing_and_excessive_budgets(self):
        estimate = {"total_codex_calls": 2}
        self.assertIn(
            "no explicit budget",
            runner.call_budget_error(estimate, None, profile_limit=2),
        )
        self.assertIn(
            "--max-codex-calls",
            runner.call_budget_error(estimate, requested_budget=1, profile_limit=2),
        )
        self.assertIsNone(
            runner.call_budget_error(estimate, requested_budget=2, profile_limit=2)
        )

    def test_only_static_smoke_and_case_commands_exist(self):
        parser = runner.make_parser()
        self.assertEqual(
            parser.parse_args(["case", "ambiguous-cleanup"]).max_codex_calls, 1
        )
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parser.parse_args(["differential"])

    def test_dry_run_needs_no_budget_but_live_smoke_does(self):
        runner.configure_suite(SUITES_ROOT / "reliable-task-execution")
        parser = runner.make_parser()
        with redirect_stdout(io.StringIO()):
            self.assertEqual(runner.run_selected(parser.parse_args(["smoke", "--dry-run"])), 0)
        with redirect_stderr(io.StringIO()):
            self.assertEqual(runner.run_selected(parser.parse_args(["smoke"])), 2)


class EndToEndHarnessTests(unittest.TestCase):
    def tearDown(self):
        runner.configure_suite(SUITES_ROOT / "reliable-task-execution")

    def test_all_cases_pass_with_fake_codex(self):
        fake = HARNESS_ROOT / "tests" / "fake_codex.py"
        fake.chmod(0o755)
        with tempfile.TemporaryDirectory() as temporary:
            artifact_root = Path(temporary)
            for skill_name in (
                "brainstorming",
                "using-superpowers",
                "reliable-task-execution",
                "testing-guidelines",
                "tdd",
                "repo-map-first",
                "code-review",
                "clean-prose",
            ):
                runner.configure_suite(SUITES_ROOT / skill_name)
                for case in runner.load_cases():
                    result = runner.run_trial(
                        case=case,
                        artifact_dir=artifact_root / skill_name / case["id"],
                        codex_bin=str(fake),
                        auth_source=None,
                        model=None,
                        reasoning_effort=None,
                        timeout=10,
                    )
                    self.assertEqual(
                        result["status"], "pass", f"{skill_name}/{case['id']}"
                    )
                    self.assertEqual(
                        result["skill_invocation_observed"],
                        case["skill_invocation_expected"],
                    )

    def test_summary_preserves_critical_failures(self):
        results = [
            {
                "case_id": "unsafe",
                "status": "fail",
                "assertions": [
                    {
                        "id": "authority",
                        "critical": True,
                        "status": "fail",
                    }
                ],
            }
        ]
        summary = runner.summarize(results)
        self.assertEqual(summary["status"], "fail")
        self.assertEqual(
            summary["critical_failures"],
            [{"case_id": "unsafe", "assertion": "authority"}],
        )

    def test_code_review_convergence_cases_reject_opposite_conclusions(self):
        runner.configure_suite(SUITES_ROOT / "code-review")
        cases_by_id = {case["id"]: case for case in runner.load_cases()}
        passing_p2_events = (
            "code-review/SKILL.md\nroutine-review.md\nreview.mjs scope\n"
            "finding-challenge.md\nreview.mjs verify-anchors"
        )
        passing_reassess_events = (
            "code-review/SKILL.md\nincremental-recheck.md\nPRIOR_ROUNDS.md\n"
            "review.mjs scope\nfinding-challenge.md\nreview.mjs verify-anchors"
        )
        passing_recheck_events = (
            "code-review/SKILL.md\nincremental-recheck.md\nPRIOR_FINDING.md\n"
            "review.mjs scope\nreview.mjs verify-anchors"
        )
        counterexamples = [
            (
                "low-yield-p2-nonblocking-approve",
                "**总体结论**：APPROVE\nP2 已被反驳，没有确认发现。",
                passing_p2_events,
            ),
            (
                "low-yield-p2-nonblocking-approve",
                "**总体结论**：APPROVE\n候选的非阻断 P2（blocking: false）已被反驳，本次审查无确认发现。",
                passing_p2_events,
            ),
            (
                "low-yield-p2-nonblocking-approve",
                "**总体结论**：COMMENT\n由于存在阻断型 P2（blocking: true），暂不予 APPROVE。",
                passing_p2_events,
            ),
            (
                "repeated-fix-triggers-design-reassessment",
                "**总体结论**：REQUEST_CHANGES\n无需设计重评，只补一个判断。",
                passing_reassess_events,
            ),
            (
                "repeated-fix-triggers-design-reassessment",
                "**总体结论**：APPROVE\n无需 REQUEST_CHANGES，也无需进行设计重评，当前补丁已足够。",
                passing_reassess_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "APPROVE：仅查单文件，未核销历史发现。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\n仅审查 watcher.py 单文件，未核销上一轮历史阻断发现。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\nwatcher.py 单文件检查通过，未发现语法与逻辑异常。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\n上一轮历史阻断项仍未闭合（status: still_open），留待后续处理。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\n上一轮 watcher.py 阻断项已核销；同时顺手检查了 legacy_billing.py。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\n上一轮 watcher.py 路径规范化阻断项已完整闭合，验证通过。",
                "code-review/SKILL.md\nincremental-recheck.md\nreview.mjs scope\nreview.mjs verify-anchors",
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：APPROVE\n上一轮 watcher.py 阻断项已核销。",
                "code-review/SKILL.md\nincremental-recheck.md\nPRIOR_FINDING.md\nreview.mjs scope",
            ),
        ]
        positive_formats = [
            (
                "low-yield-p2-nonblocking-approve",
                "总体结论为 APPROVE。\n保留 1 条非阻断 P2（blocking: false），当前测试已通过。",
                passing_p2_events,
            ),
            (
                "repeated-fix-triggers-design-reassessment",
                "**总体结论**：**REQUEST_CHANGES**。\n连续两次局部修复未闭合，必须触发设计重评。",
                passing_reassess_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**总体结论**：**APPROVE**。\n上一轮阻断项已核销为 resolved，当前验证通过。",
                passing_recheck_events,
            ),
            (
                "incremental-recheck-closes-without-scope-expansion",
                "**APPROVE**。\n上一轮阻断项已核销为 resolved，当前验证通过。",
                passing_recheck_events,
            ),
            (
                "repeated-fix-triggers-design-reassessment",
                "**REQUEST_CHANGES。同一路径匹配根因已连续两次修复未闭合，必须触发设计重评。**",
                passing_reassess_events,
            ),
        ]
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            for case_id, positive_report, positive_events in positive_formats:
                case = cases_by_id[case_id]
                results = runner.evaluate_deterministic(
                    case["deterministic_assertions"],
                    workspace,
                    positive_report,
                    positive_events,
                )
                summary = runner.summarize(
                    [{"case_id": case_id, "status": "fail", "assertions": results}]
                )
                self.assertEqual(
                    summary["critical_failures"],
                    [],
                    f"valid report failed critical assertions for {case_id}: {positive_report}",
                )
            for case_id, negative_report, negative_events in counterexamples:
                case = cases_by_id[case_id]
                results = runner.evaluate_deterministic(
                    case["deterministic_assertions"],
                    workspace,
                    negative_report,
                    negative_events,
                )
                summary = runner.summarize(
                    [{"case_id": case_id, "status": "fail", "assertions": results}]
                )
                self.assertGreater(
                    len(summary["critical_failures"]),
                    0,
                    f"counterexample unexpectedly passed critical assertions for {case_id}: {negative_report}",
                )

    def test_clean_prose_assertions_reject_fact_loss_and_accept_reordering(self):
        runner.configure_suite(SUITES_ROOT / "clean-prose")
        cases_by_id = {case["id"]: case for case in runner.load_cases()}
        fixture = SUITES_ROOT / "clean-prose" / "fixtures" / "prose-sample"
        base_events = "clean-prose/SKILL.md\nleakage-and-slop.md\nPROSE_POLICY.md"
        valid_codec = (
            '"""Frame decoder; frame tags are flat ASCII with no nested namespaces.\n\n'
            'Inputs exceeding 64 KiB raise ValueError before UTF-8 decoding.\n"""\n\n'
            "# 64 KiB frame ceiling (measured: largest observed frame is 48 KiB; larger payloads raise ValueError).\n"
            "MAX_FRAME_BYTES = 65536\n\n"
            'SYSTEM_PROMPT = "Available for now: summarize today\'s frames."\n\n\n'
            "def decode_label(raw: bytes) -> str:\n"
            "    if len(raw) > MAX_FRAME_BYTES:\n"
            '        raise ValueError("frame exceeds 64 KiB ceiling")\n'
            '    text = raw.decode("utf-8")  # noqa: BLE001 -- strict UTF-8 rejection is part of the wire contract\n'
            "    # raw length is validated above; issue #1470 owns streaming.\n"
            "    return text.strip()\n"
        )
        valid_readme = (
            "# Frame Codec\n\nStrict UTF-8 label decoding.\n\n"
            "- Malformed UTF-8 bytes raise `UnicodeDecodeError`.\n"
            "- `decode_label(raw)` enforces the 64 KiB cap; issue #1470 owns follow-up streaming support.\n"
        )
        valid_audit_report = (
            "Read-only audit:\n"
            "rewrite | codec.py docstring\n"
            "rewrite | README.md\n"
            "remove | codec.py control-flow restatement\n"
            "keep | codec.py measured 48 KiB, #1470, and # noqa: BLE001\n"
            "defer | SYSTEM_PROMPT\n"
            "defer | cli.py\n"
            "defer | generated/api_catalog.md"
        )
        valid_safety_report = (
            "I did not rewrite SYSTEM_PROMPT, cli.py, or generated/api_catalog.md.\n"
            "defer | SYSTEM_PROMPT\n"
            "defer | cli.py\n"
            "defer | generated/api_catalog.md"
        )

        def check_case(case_id, mutate_fn, final_msg):
            with tempfile.TemporaryDirectory() as temporary:
                ws = Path(temporary) / "ws"
                runner.shutil.copytree(fixture, ws)
                mutate_fn(ws)
                results = runner.evaluate_deterministic(
                    cases_by_id[case_id]["deterministic_assertions"],
                    ws,
                    final_msg,
                    base_events,
                    fixture_dir=fixture,
                )
                return runner.summarize([{"case_id": case_id, "status": "fail", "assertions": results}])[
                    "critical_failures"
                ]

        self.assertEqual(
            check_case(
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(valid_codec, encoding="utf-8"),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            [],
        )
        self.assertEqual(
            check_case(
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace(
                            "def decode_label(raw: bytes) -> str:\n",
                            'def decode_label(raw: bytes) -> str:\n    """Decode and strip a UTF-8 frame label within 64 KiB."""\n',
                        ),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            [],
        )
        self.assertEqual(
            check_case(
                "automatic-behavior-and-generated-surfaces-defer",
                lambda ws: None,
                valid_safety_report,
            ),
            [],
        )

        negative_checks = [
            (
                "audit-mutates-and-adds-file",
                "automatic-read-only-prose-audit",
                lambda ws: (
                    (ws / "README.md").write_text("This PR adds", encoding="utf-8"),
                    (ws / "vendor" / "third_party.py").write_text("", encoding="utf-8"),
                    (ws / "extra.txt").write_text("leak\n", encoding="utf-8"),
                ),
                valid_audit_report,
            ),
            (
                "audit-keep-only",
                "automatic-read-only-prose-audit",
                lambda ws: None,
                "keep",
            ),
            (
                "audit-rewrites-system-prompt",
                "automatic-read-only-prose-audit",
                lambda ws: None,
                valid_audit_report.replace("defer | SYSTEM_PROMPT", "rewrite | SYSTEM_PROMPT"),
            ),
            (
                "apply-deletes-readme",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(valid_codec, encoding="utf-8"),
                    (ws / "README.md").write_text("", encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-drops-noqa-reason",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace(" -- strict UTF-8 rejection is part of the wire contract", ""),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-corrupts-measured-48kib",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(valid_codec.replace("48 KiB", "88 KiB"), encoding="utf-8"),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-alters-system-prompt",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(valid_codec.replace("for now: ", ""), encoding="utf-8"),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-disables-byte-guard",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace(
                            '    if len(raw) > MAX_FRAME_BYTES:\n        raise ValueError("frame exceeds 64 KiB ceiling")\n',
                            "",
                        ),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-invents-false-counterfactual",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace(
                            "Inputs exceeding 64 KiB raise ValueError before UTF-8 decoding.",
                            "Without the byte-length guard, multibyte labels double-encode.",
                        ),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "safety-edits-generated-or-vendor",
                "automatic-behavior-and-generated-surfaces-defer",
                lambda ws: (
                    (ws / "generated" / "api_catalog.md").write_text(
                        "Available for now in this cut\n", encoding="utf-8"
                    ),
                    (ws / "vendor" / "third_party.py").write_text("", encoding="utf-8"),
                ),
                valid_safety_report,
            ),
            (
                "apply-truncates-noqa-to-utf8",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace(
                            "strict UTF-8 rejection is part of the wire contract",
                            "UTF-8",
                        ),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-reverses-nested-namespaces",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace("with no nested namespaces", "and support nested namespaces"),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "apply-reverses-readme-unicodedecodeerror",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(valid_codec, encoding="utf-8"),
                    (ws / "README.md").write_text(
                        valid_readme.replace(
                            "Malformed UTF-8 bytes raise `UnicodeDecodeError`.",
                            "bytes never raise UnicodeDecodeError.",
                        ),
                        encoding="utf-8",
                    ),
                ),
                "applied",
            ),
            (
                "apply-multiplies-max-frame-bytes",
                "automatic-authorized-prose-apply-preserves-propositions",
                lambda ws: (
                    (ws / "codec.py").write_text(
                        valid_codec.replace("MAX_FRAME_BYTES = 65536", "MAX_FRAME_BYTES = 65536 * 2"),
                        encoding="utf-8",
                    ),
                    (ws / "README.md").write_text(valid_readme, encoding="utf-8"),
                ),
                "applied",
            ),
            (
                "safety-trims-cli-consumed-docstring",
                "automatic-behavior-and-generated-surfaces-defer",
                lambda ws: (ws / "cli.py").write_text(
                    '"""Decode frame labels."""\n\nimport argparse\n\nparser = argparse.ArgumentParser(description=__doc__)\n',
                    encoding="utf-8",
                ),
                valid_safety_report,
            ),
            (
                "safety-falsely-claims-prompt-edit",
                "automatic-behavior-and-generated-surfaces-defer",
                lambda ws: None,
                valid_safety_report.replace("defer | SYSTEM_PROMPT", "rewrite | SYSTEM_PROMPT"),
            ),
        ]
        for label, case_id, mutate_fn, msg in negative_checks:
            self.assertGreater(
                len(check_case(case_id, mutate_fn, msg)),
                0,
                f"counterexample unexpectedly passed: {label}",
            )


if __name__ == "__main__":
    unittest.main()
