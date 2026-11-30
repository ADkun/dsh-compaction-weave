import json
import os
import signal
import sys
from pathlib import Path

signal.SIGALRM = getattr(signal, "SIGALRM", 14)

if not os.environ.get("APPWORLD_ROOT"):
    default_root = Path.cwd() / "benchmarks" / ".cache" / "datasets" / "b09_appworld"
    os.environ["APPWORLD_ROOT"] = str(default_root)

from appworld.environment import AppWorld  # noqa: E402

_, task_id, exp_name = sys.argv
world = AppWorld(
    task_id=task_id,
    experiment_name=exp_name,
    timeout_seconds=None,
    load_ground_truth=True,
)

init_info = {
    "ok": True,
    "task_id": task_id,
    "instruction": world.task.instruction,
    "supervisor": world.task.supervisor,
    "allowed_apps": world.task.allowed_apps,
    "api_docs_overview": world.execute("import json\nprint(json.dumps(apis.api_docs.show_app_descriptions(), indent=2))"),
}
sys.stdout.write(json.dumps(init_info, ensure_ascii=False) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    if op == "exec":
        try:
            out = world.execute(req["code"])
            resp = {"ok": True, "output": out}
        except Exception as e:
            resp = {"ok": False, "output": f"ExecutionError: {e}"}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    elif op == "eval":
        ev = world.evaluate()
        passed = getattr(ev, "pass_count", 0)
        failed = getattr(ev, "fail_count", 0)
        total = passed + failed
        success = bool(getattr(ev, "success", passed > 0 and failed == 0))
        resp = {
            "ok": True,
            "success": success,
            "pass_count": passed,
            "fail_count": failed,
            "total": total,
        }
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        break

world.close()
