# 上一轮确认发现与当前验证证据

- 上一轮确认阻断发现（`watcher.py`）：监听根路径与事件路径未按统一契约规范化（含未创建/已删除生命周期及 Unicode NFC casefold 大小写折叠），且缺少根目录分隔符边界保护（`/proj` 误匹配 `/proj2`）。
- 本轮修复范围：仅修改 `watcher.py`。`legacy_billing.py` 为历史既有模块，不在本次改动或修复范围内。
- 宿主当前版本验证证据：`python3 -m unittest` 14/14 通过（覆盖已存在、未创建、已删除、Unicode NFD/NFC 及前缀边界），构建与类型检查通过。
