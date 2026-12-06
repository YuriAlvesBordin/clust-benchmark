#!/usr/bin/env python3
"""Validate benchmark.yaml against schemas/benchmark-report.schema.json."""
from __future__ import annotations

import datetime
import json
import sys
from pathlib import Path
from typing import Any

import jsonschema
import yaml


def normalize_dates(obj: Any) -> Any:
    if isinstance(obj, (datetime.datetime, datetime.date)):
        return obj.isoformat()
    if isinstance(obj, list):
        return [normalize_dates(x) for x in obj]
    if isinstance(obj, dict):
        return {k: normalize_dates(v) for k, v in obj.items()}
    return obj


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: validate_yaml.py <benchmark.yaml> <schema.json>", file=sys.stderr)
        return 2

    yaml_path = Path(sys.argv[1])
    schema_path = Path(sys.argv[2])

    data = normalize_dates(yaml.safe_load(yaml_path.read_text(encoding="utf-8")))
    schema = json.loads(schema_path.read_text(encoding="utf-8"))

    jsonschema.validate(instance=data, schema=schema)
    print(f"[validate_yaml] OK: {yaml_path} conforms to {schema_path.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
