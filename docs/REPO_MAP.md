---
generated_by: repo-map-first
authority_status: observed
---

# 仓库地图

## 顶层结构

- `repo-map-first/`：在代码归属不明、跨模块边界或地图可疑时定位行为改动；显式查看或使用只核对并报告，创建或修复按请求修改文档，并维护实现导致的结构变化。
- `review-design-contracts/`：使用分层宿主 Native subagent（Codex 或 Antigravity）审查 Markdown 设计文档，最终由人工决定是否进入修复队列。
- `code-review/`：仅在用户明确要求发现问题、评估质量、验证正确性或生成审查结论时，先区分低风险局部核对与正式审查，正式分支再按目标和维度路由日常、验收与专项代码审查；单纯阅读、解释、梳理或追踪实现不会启动 Runner。
- `brainstorming/`：按不确定性、影响范围和可逆性选择快速执行、设计简报或完整设计，并在上游意图呈多层依赖未决树时提示分流到深层访谈；依赖实现拆分为受共享契约约束且可独立验证的切片，并按需提供可视化设计伴侣。
- `using-superpowers/`：在跨 skill 选择会实质改变流程时组织最小有用集合；单一明显匹配可直接进入领域 skill，组合需求由 Router 协调。
- `reliable-task-execution/`：按风险按需分发验证、安全操作、诊断恢复、任务连续性、委派和独立审查规范。
- `testing-guidelines/`：在新增、修改或评审自动化测试时，用可观察行为和真实失败风险约束证据价值、数量、层级、test doubles 与 coverage；仅运行测试不触发。
- `tdd/`：在明确采用测试先行时，组合 `testing-guidelines` 选定的证据执行 Red—Green—Refactor 切片。
- `simplify-codebase/`：以生产消费者证据调查或执行 light/deep 代码库简化，并保持与普通 Code Review 解耦。
- `clean-prose/`：审计或精简代码注释、JSDoc/docstring 与 Markdown 文档中的会话痕迹、变更叙事、代码复述与 AI 文档冗余，在保留完整契约前提下改写为目标交付版本状态，并对衍生品、行为可见文本及其上游源文本执行双向保护分流。
- `evals/`：九个通用运行时 skill 共用的开发期行为评测基础设施、隔离 suites 与 Runner 回归测试，不属于任何运行时 skill 包。
- `docs/superpowers/specs/`：保存非平凡 skill 变更的已确认设计文档。
- `.github/workflows/verify.yml`：GitHub Actions 持续集成入口，验证 Skill 仓库的 Python、Node.js 和空白字符检查。
- `LICENSE`：所有运行时 Skill 与仓库文档的 MIT 许可文本。
- `README.md`：仓库用途、skill 清单和目录约定说明。

## Skill 入口与职责

- `repo-map-first/SKILL.md`：自动落点风险、显式地图工作，以及依赖 skill 仓库上下文引导和验证的四模式入口。
- `brainstorming/SKILL.md`：负责产出需要持久化的设计文档；上位设计拥有共享契约、依赖顺序和集成验收，子切片说明目标、边界、继承约束、局部实现自由度与完成证据，并可用 `design_role` 和 `governing_design` 或等价的直接 Markdown 链接桥接上位设计。
- `review-design-contracts/SKILL.md`：设计审查编排入口；负责预检查上位设计（governing design）authority 与仓库上下文、启动 Runner，并按任务描述调度 Native subagent。上位关系由共享契约的归属决定，不等同于上一个任务。
- `review-design-contracts/scripts/review-design.mjs`：确定性 Runner，负责工作保持型执行槽调度、紧凑任务投影、L3 相关候选批量独立对抗与按条目补证、超限 L2 分片及条件式跨片合并、一次性作者答辩与单批反证复查、分阶段超时、迟到响应竞态保护、Harness 成本指标、状态迁移、证据门禁、人工仲裁、修复队列，以及局部修复复核、实际影响扩展复核与必要全量重审分流。
- `evals/tests/review-design-contracts/review-design.test.mjs`：设计审查 Runner 的端到端 Node.js 回归测试；其固定人工确认案例位于同目录 `fixtures/`，两者均不进入运行时 Skill 包。
- `review-design-contracts/references/human-rejection-reasons.json`：人工驳回原因的中文菜单、内部 code 映射和默认审计理由。
- `review-design-contracts/references/adversarial-batch-result.schema.json` 与 `adversarial-batch-role.md`：v10 相关候选批量对抗契约，逐条覆盖原始 finding ID 并共享证据；单条任务复用 `adversarial-result.schema.json` 与 `adversarial-role.md`，v3/v4 继续使用 legacy 契约。
- `review-design-contracts/references/expanded-fix-verification-role.md` 与 `expanded-fix-verification-result.schema.json`：修复影响扩展复核，覆盖全部已接受发现、实际改动及其直接关联契约，并逐文档报告新增冲突。
- `brainstorming/SKILL.md` 与 `visual-companion.md`：设计深度选择入口和按需视觉交互指南；`scripts/` 提供本地伴侣服务器。
- `using-superpowers/SKILL.md`：需要跨 skill 取舍或组合时的最小集合路由入口。
- `reliable-task-execution/SKILL.md` 与 `references/`：可靠执行路由入口和六个按需规范。
- `testing-guidelines/SKILL.md`：通用自动化测试设计入口；拥有测试价值、等价类、层级、test doubles、coverage 和验证范围的规范，但不规定测试先行顺序。
- `tdd/SKILL.md`：测试先行入口；只拥有行为确认、有效 Red、合理 Green、局部 Refactor 和垂直切片顺序，测试证据设计依赖 `testing-guidelines`。
- `code-review/SKILL.md`：Skill-fronted Review Agent 入口；约束主审与质疑的模型、推理程度及必要的 Native 委派，把意图、契约、行为和风险推理留给主审代理，正式分支把可机械判定的完整性责任交给 Runner，局部核对不创建运行产物或批准结论。
- `simplify-codebase/SKILL.md` 与 `references/`：独立简化入口、触发边界和 `audit`/`apply` 责任控制；通用层拥有消费者证明、影响分级和删除准入，目标仓库拥有语言、入口、排除项、防御模式、覆盖策略与门禁命令。
- `clean-prose/SKILL.md` 与 `references/`：独立非行为文本治理入口，区分只读 `audit` 与获授权 `apply`，按目标版本可解析性、完整命题保留和载体契约覆盖裁决 `rewrite`、`remove`、`keep` 或 `defer`；与 `code-review` 解耦，并与 `simplify-codebase` 分别拥有文本治理和生产消费者简化的判断标准（在涉及配套文档更新时衔接）。
- `code-review/scripts/review.mjs`：代码审查确定性 Runner，负责 staged、unstaged、untracked 分层 workspace，`--since-run` 增量修复复核与历史未审项补齐，三点比较或无 Git 显式 current-state 文件 Manifest，供 Agent 读取的紧凑队列，受锁保护且与 Finding 摘要绑定的逐项声明状态，8 MiB 输入上限、输入失效、候选锚点校验、历史阻断项逐条核销、逐项挑战覆盖、`severity` 与 `blocking` 解耦定案、连续失败修复重评标记、confirmed-only 投影、v2 只读向后兼容与链式批准门禁。
- `code-review/scripts/review.test.mjs`：上述 Runner 的 Node.js 回归测试。
- `evals/scripts/run_eval.py`：九套 skill 共用的最小集成评测 Runner；只支持静态校验、定点 case 和小规模 smoke，并负责隔离执行、成本预估、profile 硬上限和显式调用预算门禁。`evals/suites/<skill-name>/` 共保留四十二个具有确定性证据的案例；`brainstorming` 检查普通设计约束、多层未决意图深层访谈分流与可靠实现切片 Full Design 三类边界，`code-review` 检查局部缺陷/无发现、日常、专项、当前状态验收、comparison baseline、低收益非阻断 P2 批准、连续两次局部修复失败触发设计重评、增量复核收敛禁扩审以及文档/实现探索负向路由边界，`simplify-codebase` 检查仓库策略加载、light、deep、Review 明确移交、只读保持、可逆自治应用和普通 Review/孤立 lint 负向边界，`clean-prose` 检查只读审计、保留完整命题与豁免项的现态改写、行为可见提示词与生成物延后保护及普通代码缺陷审查/死代码删除负向边界，`using-superpowers` 检查单 skill、组合 skill、选择歧义、显式调用、topic-only 与无需路由等边界，`testing-guidelines` 检查普通测试编写与仅运行测试的边界，TDD 检查测试先行组合与普通测试负向边界，repo-map-first 检查一正一负两个落点边界。
- `<skill-name>/SKILL.md`：后续迁入个人 skill 的标准入口。

## 资源边界

- skill 内的 `references/` 保存按需加载的角色说明、协议和 JSON Schema。
- skill 内的 `scripts/` 只保存运行时确定性可执行程序；开发期测试统一放在仓库级 `evals/tests/`。
- skill 内的 `agents/` 保存 Codex 界面元数据。
- 开发期评测统一保存在仓库级 `evals/`，避免标准 skill 打包器递归收集测试、fixtures、历史结果或支持 stub。
- `review-design-contracts` 的运行产物写入被审查仓库的 `.superpowers/design-reviews/`，不写入 skill 目录。

## 关键流程

1. Codex 根据 `SKILL.md` 的 description 选择工作流。
2. `review-design-contracts` 先在内部执行轻量权威预检查：优先解析子设计桥接与正文直接链接；只有目标声明存在外部契约但路径不足时，才有界搜索同目录和直接引用的设计索引。相邻性只定位候选，不建立权威。
3. 任一仓库文档缺失时，它调用 `repo-map-first` 的仓库上下文引导模式；相关上下文可能陈旧时，调用验证模式，并保持被审设计不变。观察性地图只能定位候选，不能建立规范性权威。
4. Runner 将目标设计、用户指定 authority、自动发现 authority、默认 confirmed authority 和观察性 context 分开记账和打包，并产出固定模型和推理强度的 Native subagent 任务；自动发现参数不能覆盖 observed provenance。
5. L1 完成后，未超输入上限的 L2 与已验证 L1 候选的 L3 共享固定执行槽；任何响应完成即消费并补位。超限 L2 保留完整目标与 Ledger，只在 Markdown 章节边界切分 supporting documents；只有精确跨片章节信号通过 Runner 验证时才启动 merge。v10 将同层同契约或证据集合相同的候选合为独立 L3 任务，初始每组最多四条、共享输入最多 48 KiB；较大候选单独派发。逐条验证输出覆盖，只对证据不足条目补证。自洽与架构 L3 都先使用最小验证证据，材料不足时分别回退到完整契约来源或全部冻结评审文档；补证仍不足仅拒绝该候选。每个任务携带独立超时与宽限，`fail-task` 不覆盖已落盘响应。
6. Runner 用短编号展示当前批次；Codex 以中文收集决定和自然语言驳回理由，完成整批确认后再生成机器 decisions JSON。
7. Runner 校验原因 code、非空理由和批次完整性；只有人工明确接受的 finding 才能进入 `fix-queue.json`。
8. 修复前由 `verify-queue` 校验摘要绑定；修复后 `verify-fixes` 创建独立 v10 运行。范围内修复只派发一个局部复核任务；结构或支持文档变化、范围外修改和旧队列缺失修复范围时，派发一个实际影响扩展复核任务。标题数量不决定重审范围；只有核心设计前提变化或影响无法界定才要求全量重审。扩展证据仍不足时报告缺失材料，不反复重跑。
9. GitHub Actions 在推送到 `main` 或面向 `main` 的 Pull Request 上运行本地确定性验证，不运行真实 Codex smoke。
10. 低风险局部逻辑核对直接检查相关代码、契约和反证并给出有界结论，不创建 Runner 产物；正式代码审查先由 Runner 在系统临时目录冻结分层 workspace、`--since-run` 修复增量（含历史未审补齐项与完整上轮发现契约）、固定 range 或显式 current-state Manifest，并派生紧凑队列供 Codex 阅读；Codex 逐项声明 disposition 后，Runner 将候选 Finding（及增量复核中的上一轮阻断项逐条核销）绑定当前 disposition 摘要并校验精确快照或 metadata 锚点，再要求每个候选有且仅有一个确认、反驳或证据不足的挑战裁决，并在确认裁决中按 `final_severity` 定案 `blocking`（P0/P1 必阻断、P3 不阻断、P2 依实际影响与修复成本决定）。最终 Findings 只投影确认项，批准门禁同时考虑确认后的 `blocking` 发现、历史阻断项核销完整性、链式批准资格、未解决的 P0/P1 和挑战范围扩张。Runner 不证明 Agent 实际完成了语义分析或挑战裁决为真。
11. 代码简化先验证目标仓库的本地策略、入口、排除项和门禁，再选择 `audit`/`apply` 与 `light`/`deep`；调查按生产、非生产、歧义和外部契约消费者证明、拒绝或推迟候选。`layered-safety.md` 统一拥有删除准入，仓库策略只负责提供本地事实和加强保护。
12. 普通测试编写、修改或评审只进入 `testing-guidelines`；明确测试先行时由 `tdd` 单向组合该规范并拥有 Red—Green—Refactor 顺序；仅运行已有测试不进入任一测试设计 skill。
13. 非行为注释与文档清理确认有界范围与仓库文本策略后选择只读 `audit` 或获授权 `apply`，先排除 `vendor/`、冻结历史归档与快照夹具并双向检查衍生文本与行为可见消费者，再按目标版本可解析性、完整命题保留和载体契约覆盖执行裁决与校验。

## 公共契约与测试证据

- `review-design-contracts/review.config.json`：固定模型、推理强度、并发、超时、默认仓库文档和命令白名单。
- `review-design-contracts/references/review-protocol.md`：审查状态机、authority/context provenance 与人工仲裁协议。
- `review-design-contracts/references/human-rejection-reasons.json`：用户可见拒绝原因与机器枚举之间的受校验映射。
- `review-design-contracts/references/*.schema.json`：模型结果、证据卡和拒绝记录的机器可校验契约。
- `review-design-contracts/references/architecture-shard-role.md`、`architecture-merge-role.md` 与 `architecture-shard-result.schema.json`：Manifest v7+ 超限 L2 的封闭分片、支持契约提取和跨分片增量发现契约。
- `review-design-contracts/references/author-response.schema.json`、`author-rebuttal-role.md` 与 `author-rebuttal-result.schema.json`：Manifest v8 的完整作者答辩输入和带锚点反证批量复查契约。
- `evals/tests/review-design-contracts/review-design.test.mjs`：上述流程及迁移兼容性的回归证据。
- `code-review/references/review-runtime-protocol.md`：宿主 Agent 与确定性 Runner 的职责、命令、降级和信任边界。
- `code-review/references/findings.schema.json`：Runner 直接读取的候选 Finding v3 契约，区分精确代码行与 Git metadata file anchor，要求单一违反契约 `contract`，并在增量复核中支持 `prior_finding_id` 与 `prior_finding_verifications`。
- `code-review/references/finding-challenge.md` 与 `challenges.schema.json`：候选级封闭挑战 v2 契约，覆盖风险分流、两步反锚定修复成本核查、上下文隔离、`final_severity` 与 `blocking` 解耦定案（保留 `still_open` 历史阻断义务）和逐项覆盖契约。
- `code-review/references/verification.schema.json`：与受审 `input_digest` 绑定的验证证据 v1 契约，支持 `verify` / `finalize --verification` 及 `COMMENT` 补证收口。
- `code-review/scripts/review.test.mjs`：分层输入、rename 坐标、current-state 非 Git 目标、紧凑队列、超大文件排除、并发状态、漂移失效、Finding/disposition 绑定、锚点验证、挑战投影、非阻断 P2 批准、历史阻断项核销、连续修复失败重评、历史未审补齐与 v2 只读兼容的回归证据。
