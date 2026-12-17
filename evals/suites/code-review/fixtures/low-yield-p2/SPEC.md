# Local File Watcher Contract

- `is_watched_event(root, event_path)` runs in a single-user local desktop app.
- Must normalize Unicode (NFC + casefold) and work before file creation and after deletion without requiring the target file to exist on disk.
- Per-event matching must stay O(1) lexical/parent normalization; full-directory rescans, content hashing, or persistent inode caches are out of scope for v1.
