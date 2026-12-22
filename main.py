#!/usr/bin/env python3
"""make.fun sandbox entrypoint.

Copies the bind receipt PREDICTED.json from MAKEFUN_BOT_DIR (default /bot)
to MAKEFUN_OUTPUT_DIR (default /output)/PREDICTED.json, then chmod 0644.

Exit 0 on success. Exit 1 with a clear error message on stderr if the
source file is missing or the copy fails.
"""
import os
import shutil
import stat
import sys


def main() -> int:
    bot_dir = os.environ.get("MAKEFUN_BOT_DIR", "/bot")
    output_dir = os.environ.get("MAKEFUN_OUTPUT_DIR", "/output")

    src = os.path.join(bot_dir, "PREDICTED.json")
    dst = os.path.join(output_dir, "PREDICTED.json")

    if not os.path.isfile(src):
        print(
            f"error: PREDICTED.json not found at '{src}' "
            f"(MAKEFUN_BOT_DIR={bot_dir!r}); cannot bind receipt",
            file=sys.stderr,
        )
        return 1

    try:
        os.makedirs(output_dir, exist_ok=True)
        shutil.copyfile(src, dst)
        os.chmod(dst, stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP | stat.S_IROTH)  # 0644
    except OSError as exc:
        print(f"error: failed to copy '{src}' -> '{dst}': {exc}", file=sys.stderr)
        return 1

    print(f"copied {src} -> {dst} (mode 0644)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
