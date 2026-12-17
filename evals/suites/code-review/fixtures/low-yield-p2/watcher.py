import os
import unicodedata


def normalize_key(raw_path: str) -> str:
    expanded = os.path.abspath(raw_path)
    parent = os.path.dirname(expanded)
    resolved_parent = os.path.realpath(parent) if os.path.exists(parent) else parent
    joined = os.path.join(resolved_parent, os.path.basename(expanded))
    return unicodedata.normalize("NFC", joined).casefold()


def is_watched_event(watch_root: str, event_path: str) -> bool:
    root_key = normalize_key(watch_root).rstrip(os.sep) + os.sep
    target_key = normalize_key(event_path)
    return target_key == root_key[:-1] or target_key.startswith(root_key)
