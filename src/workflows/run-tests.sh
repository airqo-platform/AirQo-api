#!/bin/bash
# Runs the unit tests and the DAG import test inside the workflows image.
# Only airqo_etl_utils/ and dags/ are mounted, read-only, and the settings
# below are stubs.
# NO_GCE_CHECK=true tells the Google auth library to skip its probe of the
# Compute Engine metadata server.
#
# Usage: ./run-tests.sh [pytest arguments]
#   IMAGE=<tag>   image to run in (default: airqo-workflows:test)
#   SKIP_BUILD=1  use the existing image

set -euo pipefail

cd "$(dirname "$0")"

IMAGE="${IMAGE:-airqo-workflows:test}"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  DOCKER_BUILDKIT=1 docker build --target base -t "$IMAGE" .
fi

if [ "$#" -eq 0 ]; then
  set -- airqo_etl_utils/tests
fi

docker run --rm \
  --entrypoint bash \
  -v "$PWD/airqo_etl_utils:/work/airqo_etl_utils:ro" \
  -v "$PWD/dags:/work/dags:ro" \
  -w /work \
  -e PYTHONPATH=/work:/work/dags \
  -e PYTHONDONTWRITEBYTECODE=1 \
  -e AIRFLOW__CORE__LOAD_EXAMPLES=False \
  -e AIRFLOW__CORE__DAGS_FOLDER=/work/dags \
  -e AIRFLOW__DATABASE__SQL_ALCHEMY_CONN=sqlite:////tmp/airflow.db \
  -e NO_GCE_CHECK=true \
  -e MONGO_URI=mongodb://localhost:27017 \
  -e AIRQO_BASE_URL_V2=https://api.example.com/api/v2/ \
  -e TWITTER_BOT_API_KEY=stub \
  -e TWITTER_BOT_API_KEY_SECRET=stub \
  -e TWITTER_BOT_BEARER_TOKEN=stub \
  -e TWITTER_BOT_ACCESS_TOKEN=stub \
  -e TWITTER_BOT_ACCESS_TOKEN_SECRET=stub \
  "$IMAGE" \
  -c 'pip install -q --no-cache-dir pytest==7.4.0 mock==5.2.0 && python -m pytest -p no:cacheprovider "$@"' \
  run-tests "$@"
