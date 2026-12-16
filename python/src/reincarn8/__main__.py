"""`python -m reincarn8 pull <traceId>` and `python -m reincarn8 inspect <file>`: see _cli.py."""

import sys

from ._cli import main

if __name__ == "__main__":
    # A span name the console's code page cannot show is replaced, not a crash.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(errors="replace")
    sys.exit(main())
