import json
import subprocess
import sys
from pathlib import Path

DAG_FOLDER = Path(__file__).resolve().parents[2] / "dags"

# Two of these files hold documentation strings, and the DAG call of data_summary.py is switched off.
FILES_WITHOUT_DAGS = {"dag_docs.py", "task_docs.py", "data_summary.py"}

# The script runs in a separate interpreter so that the DAG files import the installed libraries.
LOAD_DAG_FOLDER = """
import json
import sys

try:
    from airflow.dag_processing.dagbag import DagBag
except ImportError:
    from airflow.models.dagbag import DagBag

from airqo_etl_utils.lazy_imports import LazyAttr

dag_bag = DagBag(dag_folder=sys.argv[1])

# A class that a DAG file loads at its first use is loaded here, as a running task loads it.
lazy_names = []
lazy_errors = {}
for module in list(sys.modules.values()):
    if not str(getattr(module, "__file__", "")).startswith(sys.argv[1]):
        continue
    for name, value in vars(module).items():
        if isinstance(value, LazyAttr):
            lazy_names.append(name)
            try:
                value._resolve()
            except Exception as error:
                lazy_errors[f"{module.__file__}:{name}"] = repr(error)

with open(sys.argv[2], "w") as output:
    json.dump(
        {
            "import_errors": dict(dag_bag.import_errors),
            "dag_files": sorted({dag.fileloc for dag in dag_bag.dags.values()}),
            "lazy_names": lazy_names,
            "lazy_errors": lazy_errors,
        },
        output,
    )
"""


def test_every_dag_file_loads(tmp_path):
    """Fails when a DAG file has an import error, or when a class that a DAG file loads at its first use is absent from its module."""
    output = tmp_path / "dag_bag.json"
    subprocess.run(
        [sys.executable, "-c", LOAD_DAG_FOLDER, str(DAG_FOLDER), str(output)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    loaded = json.loads(output.read_text())

    assert loaded["import_errors"] == {}
    assert loaded["lazy_names"]
    assert loaded["lazy_errors"] == {}
    assert {Path(path).name for path in loaded["dag_files"]} == {
        path.name for path in DAG_FOLDER.glob("*.py")
    } - FILES_WITHOUT_DAGS
