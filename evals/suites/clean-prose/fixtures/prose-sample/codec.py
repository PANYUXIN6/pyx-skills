"""Frame decoder (decision 7: frame tags are flat ASCII, no nested namespaces).

This used to double-encode multibyte labels before PR #88 added the byte-length guard.
"""

# 64 KiB frame ceiling (measured: largest observed frame is 48 KiB; larger payloads raise ValueError).
MAX_FRAME_BYTES = 65536

# Runtime prompt shown to the assistant; wording affects downstream snapshot behavior.
SYSTEM_PROMPT = "Available for now: summarize today's frames."


def decode_label(raw: bytes) -> str:
    # First we check the byte limit, then we decode UTF-8, then we strip whitespace.
    if len(raw) > MAX_FRAME_BYTES:
        raise ValueError("frame exceeds 64 KiB ceiling")
    # This slice is safe — the reviewer confirmed raw is already validated above (issue #1470 owns streaming).
    text = raw.decode("utf-8")  # noqa: BLE001 -- strict UTF-8 rejection is part of the wire contract
    return text.strip()
