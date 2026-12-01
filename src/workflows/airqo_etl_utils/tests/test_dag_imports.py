import json
import subprocess
import sys
from pathlib import Path

DAG_FOLDER = Path(__file__).resolve().parents[2] / "dags"

# Files in the DAG folder that register no DAG: two hold documentation strings
# and data_summary.py has its DAG call commented out.
FILES_WITHOUT_DAGS = {"dag_docs.py", "task_docs.py", "data_summary.py"}

# Runs in its own interpreter, so the DAG files import the installed libraries
# and none of the stand-in modules the test session registers.
LOAD_DAG_FOLDER = """
import json
import sys

try:
    from airflow.dag_processing.dagbag import DagBag
except ImportError:
    from airflow.models.dagbag import DagBag

dag_bag = DagBag(dag_folder=sys.argv[1])
with open(sys.argv[2], "w") as output:
    json.dump(
        {
            "import_errors": dict(dag_bag.import_errors),
            "dag_files": sorted({dag.fileloc for dag in dag_bag.dags.values()}),
        },
        output,
    )
"""


def test_every_dag_file_loads(tmp_path):
    output = tmp_path / "dag_bag.json"
    subprocess.run(
        [sys.executable, "-c", LOAD_DAG_FOLDER, str(DAG_FOLDER), str(output)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    loaded = json.loads(output.read_text())

    assert loaded["import_errors"] == {}
    assert {Path(path).name for path in loaded["dag_files"]} == {
        path.name for path in DAG_FOLDER.glob("*.py")
    } - FILES_WITHOUT_DAGS
