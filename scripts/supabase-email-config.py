#!/usr/bin/env python3
"""Push the auth email templates (docs/email-templates/) and custom SMTP settings to a Supabase project.

Uses the Management API (PATCH /v1/projects/{ref}/config/auth), so the repo's templates stay
the source of truth for both the dev and prod projects. Standard library only.

Needs:
  SUPABASE_ACCESS_TOKEN  personal access token (supabase.com/dashboard/account/tokens)
  PROJECT_REF            e.g. the dev project's ref

Optional, set all of SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS/SMTP_SENDER_EMAIL to also set SMTP:
  SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS,
  SMTP_SENDER_EMAIL (e.g. no-reply@kid-splitter.com), SMTP_SENDER_NAME (default "kid splitter")
  EMAIL_RATE_LIMIT       auth emails per hour (Supabase's default with custom SMTP is 30)

Usage:
  python3 scripts/supabase-email-config.py --dry-run   # print the payload, send nothing
  python3 scripts/supabase-email-config.py
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

TEMPLATES_DIR = Path(__file__).resolve().parent.parent / "docs" / "email-templates"
# file name -> Management API key suffix (mailer_subjects_<x>, mailer_templates_<x>_content)
TEMPLATES = {"confirm-signup.html": "confirmation", "reset-password.html": "recovery"}
SMTP_VARS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_SENDER_EMAIL"]


def read_template(path: Path) -> tuple[str, str]:
    """Return (subject, body): the subject comes from the header comment, which is not sent."""
    text = path.read_text(encoding="utf-8")
    header, sep, body = text.partition("-->")
    subject = re.search(r"^\s*Subject:\s*(.+?)\s*$", header, re.MULTILINE)
    if not sep or not subject:
        sys.exit(f"{path.name}: expected a leading <!-- ... Subject: ... --> comment")
    return subject.group(1), body.lstrip()


def build_payload() -> dict:
    payload: dict = {}
    for name, key in TEMPLATES.items():
        subject, body = read_template(TEMPLATES_DIR / name)
        payload[f"mailer_subjects_{key}"] = subject
        payload[f"mailer_templates_{key}_content"] = body

    smtp_set = [v for v in SMTP_VARS if os.environ.get(v)]
    if smtp_set and len(smtp_set) != len(SMTP_VARS):
        missing = ", ".join(v for v in SMTP_VARS if v not in smtp_set)
        sys.exit(f"Partial SMTP settings: also set {missing} (or none of them)")
    if smtp_set:
        payload.update(
            smtp_host=os.environ["SMTP_HOST"],
            smtp_port=os.environ["SMTP_PORT"],
            smtp_user=os.environ["SMTP_USER"],
            smtp_pass=os.environ["SMTP_PASS"],
            smtp_admin_email=os.environ["SMTP_SENDER_EMAIL"],
            smtp_sender_name=os.environ.get("SMTP_SENDER_NAME", "kid splitter"),
        )
    if os.environ.get("EMAIL_RATE_LIMIT"):
        payload["rate_limit_email_sent"] = int(os.environ["EMAIL_RATE_LIMIT"])
    return payload


def main() -> None:
    dry_run = "--dry-run" in sys.argv[1:]
    payload = build_payload()

    if dry_run:
        shown = {k: ("***" if k == "smtp_pass" else v) for k, v in payload.items()}
        for k, v in shown.items():
            if k.startswith("mailer_templates_"):
                shown[k] = f"<{len(v)} chars>"
        print(json.dumps(shown, indent=2, ensure_ascii=False))
        return

    token = os.environ.get("SUPABASE_ACCESS_TOKEN")
    ref = os.environ.get("PROJECT_REF")
    if not token or not ref:
        sys.exit("Set SUPABASE_ACCESS_TOKEN and PROJECT_REF")

    req = urllib.request.Request(
        f"https://api.supabase.com/v1/projects/{ref}/config/auth",
        data=json.dumps(payload).encode(),
        method="PATCH",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req) as resp:
            print(f"Updated {ref}: HTTP {resp.status}; keys: {', '.join(sorted(payload))}")
    except urllib.error.HTTPError as e:
        sys.exit(f"HTTP {e.code}: {e.read().decode(errors='replace')}")


if __name__ == "__main__":
    main()
