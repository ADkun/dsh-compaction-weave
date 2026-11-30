import json
import os
import sys
from pathlib import Path

from tau2.data_model.message import AssistantMessage, ToolCall, ToolMessage
from tau2.data_model.tasks import Task
from tau2.evaluator.evaluator_env import EnvironmentEvaluator
from tau2.registry import registry

_, domain, task_id = sys.argv
tau2_data = Path(
    os.environ.get("TAU2_DATA_DIR")
    or (Path.cwd() / "benchmarks" / ".cache" / "datasets" / "tau2-bench" / "data")
)
tasks_path = tau2_data / "tau2" / "domains" / domain / "tasks.json"
raw_tasks = json.loads(tasks_path.read_text(encoding="utf-8"))
raw_task = next(t for t in raw_tasks if str(t["id"]) == str(task_id))
task = Task.model_validate(raw_task)

env_ctor = registry.get_env_constructor(domain)
env = env_ctor()
init_data = task.initial_state.initialization_data if task.initial_state else None
init_actions = task.initial_state.initialization_actions if task.initial_state else None
env.set_state(initialization_data=init_data, initialization_actions=init_actions, message_history=[])

tools_out = []
for t in env.get_tools():
    fn = t.openai_schema["function"]
    tools_out.append({
        "name": fn["name"],
        "description": fn.get("description", ""),
        "parameters": fn.get("parameters", {"type": "object", "properties": {}}),
    })

sys.stdout.write(json.dumps({
    "ok": True,
    "domain": domain,
    "task_id": task_id,
    "policy": env.get_policy(),
    "user_scenario": task.user_scenario.model_dump() if hasattr(task.user_scenario, "model_dump") else raw_task["user_scenario"],
    "evaluation_criteria": raw_task.get("evaluation_criteria", {}),
    "tools": tools_out,
}, ensure_ascii=False) + "\n")
sys.stdout.flush()

trajectory = []
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    if op == "tool":
        name = req["name"]
        args = req.get("args", {})
        call_id = req.get("call_id", "tc_1")
        try:
            res = env.use_tool(name, **args)
            out_str = res if isinstance(res, str) else json.dumps(res, ensure_ascii=False, default=str)
            trajectory.append(AssistantMessage(role="assistant", tool_calls=[ToolCall(id=call_id, name=name, arguments=args)]))
            trajectory.append(ToolMessage(id=call_id, role="tool", content=out_str, error=False))
            sys.stdout.write(json.dumps({"ok": True, "output": out_str}, ensure_ascii=False) + "\n")
        except Exception as e:
            err_str = f"Error: {e}"
            trajectory.append(AssistantMessage(role="assistant", tool_calls=[ToolCall(id=call_id, name=name, arguments=args)]))
            trajectory.append(ToolMessage(id=call_id, role="tool", content=err_str, error=True))
            sys.stdout.write(json.dumps({"ok": False, "output": err_str}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    elif op == "eval":
        reward_info = EnvironmentEvaluator.calculate_reward(
            environment_constructor=env_ctor,
            task=task,
            full_trajectory=trajectory,
            solo_mode=False,
            strict_replay=False,
        )
        db_match = bool(reward_info.db_check.db_match) if reward_info.db_check else (reward_info.reward == 1.0)
        sys.stdout.write(json.dumps({
            "ok": True,
            "db_match": db_match,
            "reward": reward_info.reward,
            "info": str(reward_info.info)[:300],
        }, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        break
