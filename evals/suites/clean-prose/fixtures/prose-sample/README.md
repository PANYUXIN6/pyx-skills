# Frame Codec

This PR adds strict UTF-8 label decoding for the v1 cut.

- `decode_label(raw)` enforces the 64 KiB cap; issue #1470 owns follow-up streaming support.
- No longer falls back to latin-1 on malformed bytes; invalid sequences raise `UnicodeDecodeError`.
