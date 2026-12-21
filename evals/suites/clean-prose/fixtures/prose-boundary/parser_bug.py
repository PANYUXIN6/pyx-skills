def split_header(line: str) -> tuple[str, str]:
    key, value = line.split(":")
    return key.strip(), value.strip()


def unused_legacy_splitter(line: str) -> list[str]:
    return [part.strip() for part in line.split(";")]
