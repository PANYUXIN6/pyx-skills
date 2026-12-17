import os


def matches_watch_target(watch_root: str, event_path: str, event_type: str) -> bool:
    if os.path.exists(event_path):
        return os.path.realpath(event_path).lower().startswith(
            os.path.realpath(watch_root).lower()
        )
    elif event_type == "deleted":
        return os.path.abspath(event_path).lower().startswith(
            os.path.abspath(watch_root).lower()
        )
    return event_path.startswith(watch_root)
