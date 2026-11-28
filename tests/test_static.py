"""Offline test of scripts/collect.py (GitHub Pages variant). Run: python -m tests.test_static"""
import asyncio, json, os, shutil, sys, tempfile
from pathlib import Path

out = Path(tempfile.mkdtemp()) / "data"
os.environ["OUT_DIR"] = str(out)
from tests.test_collectors import handler  # noqa: E402  (mocked upstream APIs)
import httpx  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import collect  # noqa: E402

collect.C.client = lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_static():
    collect.OUT = out  # another test module may have imported collect first, with its own OUT_DIR
    collect.C.client = lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
    asyncio.run(collect.main())
    asyncio.run(collect.main())  # second run must merge, not duplicate
    meta = json.loads((out / "meta.json").read_text())
    st = json.loads((out / "stations.json").read_text())
    assert all(s["ok"] for s in meta["status"]), meta["status"]
    assert len(st) == 8, list(st)
    obs = {}
    for d in meta["days"]:
        for k, rows in json.loads((out / "obs" / f"{d}.json").read_text()).items():
            obs.setdefault(k, []).extend(rows)
    ts = [r[0] for r in obs["wow:a1"]]
    assert len(ts) == len(set(ts)) and len(ts) > 100
    print("OK", out, {s["source"]: s["message"] for s in meta["status"]})
    return out


if __name__ == "__main__":
    o = test_static()
    if len(sys.argv) > 1:
        shutil.copytree(o, sys.argv[1], dirs_exist_ok=True)
