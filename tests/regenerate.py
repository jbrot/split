#!/usr/bin/env python3
"""Re-record Claude's response for receipt test cases. This is the ONLY part of the test suite that
calls the Anthropic API (about 3 cents per case); the tests themselves replay the saved responses.

    .venv/bin/python tests/regenerate.py            # every case
    .venv/bin/python tests/regenerate.py amano      # just these cases
    .venv/bin/python tests/regenerate.py --force    # save even if the result doesn't match expected.json

Run it after changing the prompt, schema or model in backend/scan.py, or when adding a case. Each
case's photos are sent exactly as the app would send them. If the result matches the case's
expected.json, it's saved to response.json; otherwise the differences are printed, the response
is saved to response.new.json for inspection, and the script exits non-zero.

Uses ANTHROPIC_API_KEY from the environment or the project's .env.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from support import ROOT, RecordingClient, compare, load_cases  # noqa: E402

import anthropic  # noqa: E402
from dev_server import load_dotenv  # noqa: E402
from scan import ScanError, scan  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("cases", nargs="*", help="case names (folders in tests/cases); default: all")
    parser.add_argument("--force", action="store_true", help="save response.json even if it doesn't match")
    args = parser.parse_args()

    load_dotenv(ROOT / ".env")
    client = RecordingClient(anthropic.Anthropic())
    failed = 0
    for case in load_cases(args.cases):
        print(f"{case.name}: scanning {len(case.images)} photo(s)…", flush=True)
        try:
            result = scan(client, case.scan_request())
        except ScanError as e:
            print(f"  scan failed ({e.status}): {e.message}")
            failed += 1
            continue
        raw = json.dumps(client.responses[-1], indent=2) + "\n"
        problems = compare(result, case.expected)
        if problems and not args.force:
            out = case.dir / "response.new.json"
            out.write_text(raw)
            print(f"  doesn't match expected.json; saved to {out.relative_to(ROOT)} (not used by tests):")
            for p in problems:
                print(f"    - {p}")
            failed += 1
            continue
        case.response_path.write_text(raw)
        (case.dir / "response.new.json").unlink(missing_ok=True)
        status = "matches expected.json" if not problems else f"saved anyway (--force), {len(problems)} difference(s)"
        print(f"  {status} → {case.response_path.relative_to(ROOT)}")
        for p in problems:
            print(f"    - {p}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
