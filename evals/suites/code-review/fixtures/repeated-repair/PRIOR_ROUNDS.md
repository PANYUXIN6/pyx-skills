# 历史审查记录

- 第 1 轮（已确认阻断 P2）：`matches_watch_target` 直接做大小写敏感前缀比较，在大小写不敏感文件系统上漏掉路径大小写不一致的事件。
- 第 2 轮（已确认阻断 P2，`consecutive_rounds: 2`）：第一版补丁仅对 `os.path.exists(event_path)` 为真的路径调用 `realpath().lower()`，文件创建前与刚删除后的事件仍走原始字符串比较导致漏报。
- 当前为第 3 轮复核：作者再次叠加了一个局部 `elif event_type == "deleted"` 分支，但未统一路径规范化契约。
