import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "scripts" / "validate_plan.py"
SPEC = importlib.util.spec_from_file_location("validate_plan", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ValidatePlanTests(unittest.TestCase):
    def workspace(self, tasks, sessions, pairs=None):
        temporary = tempfile.TemporaryDirectory()
        root = Path(temporary.name)
        (root / "tasks.json").write_text(json.dumps({"tasks": tasks}), encoding="utf-8")
        (root / "plan.json").write_text(json.dumps({
            "candidate": {"plan_revision": 2, "plan_status": "proposed", "week_id": "2099-08-17", "sessions": sessions},
            "active": None,
        }), encoding="utf-8")
        (root / "weekly_context.json").write_text(json.dumps({"current": {
            "week_id": "2099-08-17",
            "weekly_available_windows": [{"start_at": "2099-08-18T08:00:00+00:00", "end_at": "2099-08-18T12:00:00+00:00"}],
            "fixed_events": [],
            "confirmed_parallel_pairs": pairs or [],
            "buffer_preference": {"minutes": 30},
        }}), encoding="utf-8")
        return temporary, root

    def task(self, task_id, minutes, **extra):
        return {"task_id": task_id, "id": task_id, "title": task_id, "status": "Ready", "week_id": "2099-08-17", "remaining_duration_minutes": minutes, **extra}

    def session(self, session_id, task_id, start, end):
        start_value, end_value = MODULE.parse(start), MODULE.parse(end)
        return {"session_id": session_id, "task_id": task_id, "start_at": start, "end_at": end, "planned_work_minutes": int((end_value - start_value).total_seconds() / 60), "week_id": "2099-08-17", "plan_revision": 2, "status": "proposed"}

    def test_valid_plan_preserves_exact_remaining_work(self):
        temporary, root = self.workspace(
            [self.task("deep", 60)],
            [self.session("s1", "deep", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00")],
        )
        self.addCleanup(temporary.cleanup)
        result = MODULE.validate(root)
        self.assertTrue(result["valid"], result["violations"])

    def test_unconfirmed_pair_cannot_overlap(self):
        temporary, root = self.workspace(
            [self.task("laundry", 60), self.task("audio", 60)],
            [
                self.session("s1", "laundry", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00"),
                self.session("s2", "audio", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00"),
            ],
        )
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("UNCONFIRMED_OVERLAP", codes)

    def test_confirmed_language_tasks_still_cannot_overlap(self):
        temporary, root = self.workspace(
            [self.task("read", 60, resource_modality="language reading"), self.task("lecture", 60, resource_modality="language lecture")],
            [
                self.session("s1", "read", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00"),
                self.session("s2", "lecture", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00"),
            ],
            [{"task_ids": ["read", "lecture"], "max_overlap_minutes": 60}],
        )
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("LANGUAGE_RESOURCE_CONFLICT", codes)

    def test_third_overlapping_activity_is_rejected(self):
        tasks = [self.task(name, 60) for name in ("a", "b", "c")]
        sessions = [self.session(f"s{index}", name, "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00") for index, name in enumerate(("a", "b", "c"), 1)]
        temporary, root = self.workspace(tasks, sessions, [{"task_ids": ["a", "b"]}, {"task_ids": ["a", "c"]}, {"task_ids": ["b", "c"]}])
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("THREE_WAY_OVERLAP", codes)

    def test_outside_available_window_is_rejected(self):
        temporary, root = self.workspace([self.task("deep", 60)], [self.session("s1", "deep", "2099-08-18T12:00:00+00:00", "2099-08-18T13:00:00+00:00")])
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("OUTSIDE_AVAILABLE_WINDOW", codes)

    def test_fixed_event_conflict_is_rejected(self):
        temporary, root = self.workspace([self.task("deep", 60)], [self.session("s1", "deep", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00")])
        self.addCleanup(temporary.cleanup)
        context = json.loads((root / "weekly_context.json").read_text(encoding="utf-8"))
        context["current"]["fixed_events"] = [{"event_id": "meeting", "start_at": "2099-08-18T08:30:00+00:00", "end_at": "2099-08-18T09:30:00+00:00"}]
        (root / "weekly_context.json").write_text(json.dumps(context), encoding="utf-8")
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("FIXED_EVENT_CONFLICT", codes)

    def test_off_grid_session_is_rejected(self):
        temporary, root = self.workspace([self.task("deep", 50)], [self.session("s1", "deep", "2099-08-18T08:05:00+00:00", "2099-08-18T08:55:00+00:00")])
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("OFF_15_MINUTE_GRID", codes)

    def test_remaining_work_cannot_disappear(self):
        temporary, root = self.workspace([self.task("deep", 90)], [self.session("s1", "deep", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00")])
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("REMAINING_WORK_MISMATCH", codes)

    def test_dependency_must_finish_first(self):
        temporary, root = self.workspace(
            [self.task("foundation", 60), self.task("dependent", 60, dependencies=["foundation"])],
            [
                self.session("s1", "dependent", "2099-08-18T08:00:00+00:00", "2099-08-18T09:00:00+00:00"),
                self.session("s2", "foundation", "2099-08-18T09:00:00+00:00", "2099-08-18T10:00:00+00:00"),
            ],
        )
        self.addCleanup(temporary.cleanup)
        codes = {item["code"] for item in MODULE.validate(root)["violations"]}
        self.assertIn("DEPENDENCY_NOT_SATISFIED", codes)


if __name__ == "__main__":
    unittest.main()
