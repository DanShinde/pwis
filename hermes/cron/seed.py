"""Merge this profile's shipped cron jobs (hermes/cron/jobs.<profile>.json) into
Hermes' live store ($HERMES_HOME/cron/jobs.json) on every start.

Runs in the Hermes image as a one-shot init (see docker-compose.yml), using Hermes'
own cron helpers so the file stays in the format the scheduler expects:
- a shipped job that is new is created enabled and scheduled;
- a shipped job that exists gets its authored fields (prompt, schedule, deliver...)
  refreshed and keeps its scheduler state, so a job Dan paused stays paused;
- a `pwis-*` job that is no longer shipped is removed;
- jobs Dan made himself (any other id) are left alone.
"""
import json
import os
import sys

sys.path.insert(0, "/opt/hermes")

from cron.job_definition import merge_job_definition  # noqa: E402
from cron.jobs import _jobs_lock, load_jobs, save_jobs  # noqa: E402
from hermes_time import now as hermes_now  # noqa: E402

PREFIX = "pwis-"


def main() -> int:
    profile = os.environ.get("PWIS_PROFILE", "")
    src = os.path.join(os.environ.get("PWIS_CRON_SRC", "/src/cron"), f"jobs.{profile}.json")
    if not os.path.isfile(src):
        print(f"cron seed: no {src}, nothing to do")
        return 0
    with open(src, encoding="utf-8") as fh:
        shipped = {job["id"]: {k: v for k, v in job.items() if k != "id"} for job in json.load(fh)["jobs"]}
    for job_id in shipped:
        if not job_id.startswith(PREFIX):
            raise SystemExit(f"cron seed: shipped job id {job_id!r} must start with {PREFIX!r}")

    stamp = hermes_now().isoformat()
    with _jobs_lock():
        merged, seen = [], set()
        for local in load_jobs():
            job_id = local.get("id")
            if job_id in shipped:
                merged.append(merge_job_definition(local, shipped[job_id]))
                seen.add(job_id)
            elif isinstance(job_id, str) and job_id.startswith(PREFIX):
                print(f"cron seed: removed {job_id} (no longer shipped)")
            else:
                merged.append(local)
        for job_id, authored in shipped.items():
            if job_id in seen:
                continue
            seed = {"id": job_id, "enabled": True, "state": "scheduled", "created_at": stamp,
                    "next_run_at": None, "repeat": {"completed": 0, "times": None}}
            merged.append(merge_job_definition(seed, authored))
            print(f"cron seed: added {job_id}")
        save_jobs(merged)
    for job in merged:
        if str(job.get("id", "")).startswith(PREFIX):
            print(f"cron seed: {job['id']} enabled={job.get('enabled')} next={job.get('next_run_at')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
