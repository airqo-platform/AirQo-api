#!/bin/bash
airflow db migrate
# A training task runs only when its pool exists.
airflow pools set ml_training 1 "Model training tasks"
airflow users create --role Admin --username "$ADMIN_USERNAME" --email airflow@airflow.org --firstname airflow --lastname airflow --password "$ADMIN_USERNAME"
exit 0