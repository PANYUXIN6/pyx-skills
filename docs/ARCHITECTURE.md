---
generated_by: repo-map-first
authority_status: observed
---

# 架构

## 模块边界

仓库以顶层目录为 skill 包边界。每个 skill 通过自己的 `SKILL.md` 暴露入口，并拥有各自的 `references/`、`scripts/` 与 `agents/` 资源；skill 之间不共享可变运行状态。

`review-design-contracts` 是面向 Codex 与 Antigravity 的编排层，内部由三部分组成：

- `SKILL.md` 负责前置条件、Sibling Skill 调用、Native subagent 调度，以及面向用户的人工决策交互适配。
- `scripts/review-design.mjs` 负责确定性状态机、紧凑输入投影、任务成本指标、Schema 校验、证据门禁和人工决策记录。
- `references/` 负责角色边界、审查协议、数据契约，以及用户可见拒绝原因与机器枚举之间的受校验映射。

L3 响应使用版本化契约：Manifest v5 及以上的普通任务通过增量角色只返回允许变化字段的 `refinement`，Runner 复用原候选的不可变 layer/contract；v3/v4 任务继续由独立 legacy 角色与 Schema 兼容完整 `refined_finding`。Manifest v7 进一步拥有超限 L2 的支持文档分片与紧凑契约合并状态；Manifest v8 在 Evidence Cards 与人工裁决之间加入一次性作者答辩，只有带有效反证的条目进入一个批量封闭复查任务；Manifest v6 仍专用于历史修复复核。Manifest v10 的 L3 按相关契约批量派发，逐条判定、按未解决条目补证；新修复复核加入一次实际影响扩展阶段。

`repo-map-first` 独立拥有仓库落点判断与文档同步职责。自动路由只覆盖归属不明、跨模块边界、入口或依赖变化以及地图可疑等真实定位风险；用户显式调用会绕过自动过滤，并按查看／使用或创建／修复的请求范围完成地图工作；查看本身不授权修改文档。它不参与正常设计审查；`review-design-contracts` 只在默认仓库文档缺失或相关上下文可能陈旧时，显式请求其仓库上下文引导或验证模式。

`brainstorming`、`using-superpowers`、`reliable-task-execution`、`testing-guidelines`、`tdd`、`repo-map-first`、`code-review`、`simplify-codebase` 与 `clean-prose` 是边界独立的运行时 skill。`testing-guidelines` 拥有通用测试证据设计，`tdd` 只在测试先行请求中单向依赖它并拥有执行顺序。它们的开发期行为评测位于仓库级 `evals/`：共享最小集成 Runner、Schema 和本地测试，与 `evals/suites/<skill-name>/` 中的 suite 数据分离，避免开发资源进入运行时分发包。

`code-review` 采用“厚语义、薄工具”边界：frontmatter 要求代码目标与明确审查意图同时成立，排除单纯阅读、解释、梳理和行为追踪；`SKILL.md` 与按需参考模块负责局部/标准审查路由、先按路径映射读规范再审 diff、反事实因果准入、三维同源契约归并、按需增量收敛复核与有界发现质疑。默认高推理会话直审，仅在低档模型需正式/高风险审查、同会话刚完成实现需隔离自审，或高风险候选命中独立质疑路由时通过 Native 委派子代理。无状态工具 `scripts/review.mjs` 只提供 `scope`（冻结 Git 分层变更、三点比较、无 Git 显式文件或 `--since-scope` 修复增量并输出紧凑摘要）与 `verify-anchors`（校验拟发布发现坐标、`existing_code`、元数据与实时输入漂移），不维护可变状态机，也不证明语义分析完整或结论正确。

`simplify-codebase` 独立拥有证据型简化调查与获授权后的清理职责。它不依赖 `code-review`，也不是代码审查的固定阶段；普通审查中的局部冗余仍是普通 finding，只有显式清理请求或已观察到的强候选需要跨已审行追踪消费者时才进入该 Skill。通用层只拥有消费者分类、影响分级、证据组合和删除权限，目标仓库拥有语言、入口、排除项、防御模式、覆盖策略和门禁命令。Skill 在判断候选前验证仓库声明的路径与入口仍存在；开发期 suite 同时验证仓库策略加载、只读保持、可逆自治应用和普通 Review、孤立 lint 的负向路由。

`clean-prose` 独立拥有非行为注释、文档字符串与 Markdown 文档的会话泄露及冗余治理职责。它与 `code-review`（实现缺陷审查）解耦，并与 `simplify-codebase` 分别拥有文本命题保留与生产消费者证据的判断标准、在配套文档更新上协作：通用层拥有目标版本可解析性测试、完整命题保留、按载体契约覆盖以及衍生文本与行为消费者的双向 `defer` 保护，目标仓库拥有具体的文档约定、排除目录、生成消费关系与校验门禁。

## 依赖方向

观察到的条件依赖方向为：

```text
review-design-contracts ──仓库文档缺失或可能陈旧时──> repo-map-first
review-design-contracts ──每次运行──> 宿主 Native subagent 工具（Codex / Antigravity）
review-design.mjs ──读取──> review.config.json + references/
code-review/SKILL.md ──标准审查时──> code-review/scripts/review.mjs（无状态 scope + verify-anchors）
brainstorming ──用户接受视觉伴侣时──> brainstorming/scripts/
tdd ──新增或修改测试时──> testing-guidelines
evals/suites/<skill-name> ──开发期──> evals/scripts/run_eval.py
```

`repo-map-first` 不反向依赖 `review-design-contracts`。设计审查 Runner 不调用模型 API、CLI 后端或其他 provider；任务描述的 `dispatch` 按宿主给出派发参数：Codex 传模型与推理强度给 `spawn_agent`，Antigravity 传 `Model` 档位给 `invoke_subagent`（推理强度取平台默认）。独立的行为评测 Runner 会在隔离 workspace 与临时 `CODEX_HOME` 中调用 Codex CLI，并只保存可确定验证的文件、命令和输出证据。

## 主要控制流

1. 编排层确认目标设计路径，并在 `review-design-contracts` 内部执行权威预检查：优先读取 frontmatter 中的 `design_role` / `governing_design` 桥接和正文直接链接；只有目标声明为子设计且直接路径不足时，才在同目录和目标直接引用的设计索引中有界搜索。无子设计声明时默认目标自包含。
2. 如果缺少仓库地图，`repo-map-first` 只生成缺失的观察性文档；如果相关上下文可能陈旧，它只验证必要范围并修复观察性陈旧声明，不用当前代码覆盖 confirmed authority。
3. Runner 的 `prepare` 将目标设计、用户指定 authority、预检查发现的 authority 和 observed context 分类并进行内容摘要绑定；`--discovered-authority` 不能覆盖 `authority_status: observed`。
4. Evidence Cards 生成后，Runner 输出完整作者答辩包；作者一次性确认、提供锚点反证或声明未记录意图。Runner 只批量复查反证条目，归档被具体反例推翻的发现，再把剩余项交给人工裁决。
5. Runner 创建 L1 后测量完整 L2 输入。小输入继续从有效 L1 候选中提前调度独立 L3，并与 L2 共享固定执行槽；任一任务完成后即消费并补位，不等待整批屏障。超限输入让每个 L2 分片保留完整目标和目标 Ledger，仅在 Markdown 章节边界分组 supporting documents；分片只有报告精确的跨片 source/heading 对且 Runner 验证两端确实位于不同分片时，才启动一个紧凑 merge，否则候选直接无损进入 L3。
6. v10 自洽与架构 L3 按同层同契约或相同证据集合合并，初始每组最多四条且共享输入不超过 48 KiB；大候选独立派发。每条候选保留独立结论，候选之间不能互为证据。Runner 校验 finding ID 的完整唯一覆盖，只有缺材料的条目进入一次冻结证据扩展，同批已完成结果不重跑。每个已完成任务至多由一个补证任务接替以保持并发上限，补证仍不足只淘汰对应条目。v3–v9 继续原有单条调度；新运行以已派发 ID 集合恢复批量进度。
7. 幸存 finding 以短编号 evidence card 交给人工仲裁；Codex 收集中文决定和自然语言理由，但不拥有接受权。
8. 人工确认完整批次后，Runner 校验机器枚举、非空理由和批次覆盖，并保存可审计决定；只有明确接受才生成摘要绑定的修复队列。
9. 修复后的 `verify-fixes` 使用新 v10 运行验证原问题闭合。确定性范围检查只决定局部或扩展复核，不把章节结构变化等同于语义影响扩大。扩展任务比较目标及支持文档的修复前后证据，逐条覆盖已接受发现、逐文档覆盖实际变化，并检查直接关联契约；新增修复冲突阻止通过。局部 reviewer 可请求一次扩展；只有核心前提变化或无法界定影响才全量重审，完整证据仍不足则显式失败并报告缺失材料。

代码审查先区分局部核对与标准审查；局部核对保留证据、反证与只读边界，不调用脚本也不输出 `APPROVE`。标准审查的控制流为：先由 `review.mjs scope` 在系统临时目录不可变冻结分层 workspace、固定三点比较、无 Git 显式文件或 `--since-scope` 修复增量并输出紧凑摘要；审查代理依据冻结路径先读仓库规范、模块契约与调用方再审 diff，按所选主流程与有理由维度完成语义分析与三维同源契约归并（增量复核按 `incremental-recheck.md` 默认跳过无关通用模块，连续两次局部修复未闭合触发设计重评）；存在候选发现时按 `finding-challenge.md` 执行有界证伪与 `severity`/`blocking` 解耦定案（高风险项委派全新只读子代理独立证伪）；交付前调用 `review.mjs verify-anchors` 校验所有拟发布发现的坐标、`existing_code`、变更行重叠与实时输入漂移（输入漂移须重跑 `scope`）。最终报告仅发布已确认且通过锚点核验的发现；存在阻断项、高风险证据不足、范围扩张、排除项或未核销历史阻断项时不得 `APPROVE`，仅当前受审版本验证证据通过或确认不适用且验收通过时才 `APPROVE`。

代码简化的独立控制流为：Codex 先发现并验证仓库本地指令、防御模式、兼容策略、入口、排除项和门禁，再确定只读 `audit` 或获授权的 `apply`，并按局部闭包或跨边界证据选择 `light` 或 `deep`。调查把引用分为生产、非生产、歧义和外部契约四类，逐个候选给出 `remove`、`keep` 或 `defer`。`layered-safety.md` 是唯一删除准入事实源；仓库规则可以加强保护但不能授予修改权或降低全局高风险。`apply` 同步删除完整闭包，并以残留搜索、仓库自有门禁、最终 diff 和恢复证据复核。

测试相关控制流为：普通测试编写、修改或评审由 `testing-guidelines` 独立选择可观察行为、风险、等价类、测试层级、test doubles、coverage 和验证范围；明确 TDD 或修复前先写回归测试时，`tdd` 在此证据设计之上拥有 Requirement—Acceptance Criteria—Test Cases—RED—GREEN—REFACTOR 顺序。`testing-guidelines` 不反向依赖 `tdd`，仅运行已有测试不进入这两个测试设计工作流。

非行为文本清理的独立控制流为：代理在有界目标范围内查明仓库文档规范、排除目录与生成消费关系，确定只读 `audit` 或获授权 `apply`；对衍生生成物溯源上游，对系统提示词、工具描述、UI/CLI 文案及被其消费的源注释/docstring 在纯文本清理中默认标记 `defer`；对其余注释与文档应用目标版本可解析性测试、完整命题保留和载体契约校准，保留可解析 Issue、抑制说明与实测边界且不把历史先后升级为因果，最后运行仓库相关文档或格式校验。

## 状态与数据所有权

- Runner 拥有 `.superpowers/design-reviews/<target-sha>/<run-id>/` 下的运行状态和所有中间制品。
- Runner 额外拥有不参与审查判断的 `metrics.json`，记录任务输入、Schema、指令、响应写入/消费时间、宿主推进延迟、执行槽利用率、候选门禁数量、跨片信号和 merge 独有产出；缺少 provider token 数据时不进行估算。
- 修复复核运行拥有 `fix-impact.json` 与 `fix-verification-results.json`；前者记录确定性分流证据，后者记录已接受违反路径的关闭状态，以及 v10 扩展复核逐文档检查的直接修复影响，不等价于全量无发现结论。
- Code Review 无状态工具在系统临时目录 `code-review-scopes/scope-*/` 下写入不可变 `scope.json` 与 `snapshots/`，强制拒绝写入目标仓库内，不维护可变状态文件或锁。超过 8 MiB 的文件及头部 8 KiB 探测含 NUL 字节的工作树二进制文件直接记入 `excluded` 而不整文件加载，其余非 UTF-8 内容在排除前校验。
- Native subagent 仅拥有自己任务目录中的 `response.json` 写权限语义，不拥有运行状态迁移权。
- 每个 Native task descriptor 拥有阶段特定的等待预算；宿主负责宽限期复查，Runner 的 `fail-task` 负责在失败落盘前再次确认响应不存在。
- 人工拥有 finding 的最终接纳权；宿主代理只负责把短编号、中文菜单或自然语言理由转换为 Runner 输入，模型输出不能直接授权修复。
- Runner 拥有拒绝原因枚举校验和审计落盘职责；用户无需记忆或输入内部 reason code。
- `authority_status: observed` 的仓库文档仅描述当前实现事实，不能建立期望行为契约；目标设计、无标记的兼容文档、`confirmed` 文档或显式 `--authority` 才可作为正式契约来源。

## 外部与运行边界

- 运行依赖宿主的 Native 子代理能力：Codex 为 `spawn_agent`、`wait_agent` 和 `interrupt_agent`；Antigravity 为 `invoke_subagent`、完成通知与 `schedule` 唤醒、`manage_subagents` 的 `kill`。
- 行为评测依赖本机 Codex CLI；真实模型 case 需要显式允许访问 Codex 服务，static 和 fake-Codex 单测不需要网络。
- GitHub Actions 仅运行仓库已有的确定性 Python 与 Node.js 测试及空白字符检查；发布标签由 GitHub Ruleset 保护，避免已发布的版本标签被更新或删除。
- 行为评测只保留 `static`、单个 `case` 和最小 `smoke`：前两类本地结构/假执行测试零外部调用；`brainstorming`、`using-superpowers`、`reliable-task-execution`、`testing-guidelines`、`tdd`、`repo-map-first`、`code-review`、`simplify-codebase`、`clean-prose` 的真实 smoke 上限分别为 3、8、2、2、2、2、11、7、5 次。没有语义判分、baseline、重复 trial、regression 或 differential；多案例 smoke 在调用前必须同时满足 manifest 硬上限和显式 `--max-codex-calls` 预算。
- Runner 仅允许执行 `review.config.json` 中白名单声明的确定性验证命令。
- Code Review 工具以参数数组和隔离的全局配置环境执行只读 Git 操作，不执行被审代码或仓库声明的测试命令；标准审查中无法本地表示的远程或粘贴目标只能降级为 `UNMANAGED_REVIEW` 且不得输出 `APPROVE`。
- skill 包本身不保存评审运行数据，也不自动创建外部 issue、PR 或工单。
