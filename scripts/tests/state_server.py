"""daemon/state.py over stdin and stdout, for test_state_sync.cjs.

One JSON request per line, one JSON answer: {"get": hash}, {"put": [hash, key,
value, ts]} or {"reset": true}. The real store, without the HTTP in between.
"""
import json
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "daemon"))
import state

with tempfile.TemporaryDirectory() as temp:
    state.DB_PATH = pathlib.Path(temp) / "state.db"
    for line in sys.stdin:
        request = json.loads(line)
        if "put" in request:
            answer = state.put(*request["put"])
        elif "reset" in request:
            answer = state.forget(request["reset"])
        else:
            answer = state.get_all(request["get"])
        print(json.dumps(answer), flush=True)
