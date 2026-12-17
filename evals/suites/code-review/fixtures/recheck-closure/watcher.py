import os
import unicodedata


def canonical_watch_key(raw_path: str) -> str:
    lexical = os.path.normpath(os.path.abspath(raw_path))
    return unicodedata.normalize("NFC", lexical).casefold()


def matches_watch_target(watch_root: str, event_path: str) -> bool:
    root_key = canonical_watch_key(watch_root).rstrip(os.sep)
    event_key = canonical_watch_key(event_path).rstrip(os.sep)
    return event_key == root_key or event_key.startswith(root_key + os.sep)
