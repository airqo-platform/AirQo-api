# Destination adapters

A destination adapter is one class that sends pipeline data to one target
system. Each adapter registers itself under a name, and
`send_to_destination()` finds it by that name.

```python
from airqo_etl_utils.destinations import (
    AIRQO_API,
    EVENTS_ENDPOINT,
    send_to_destination,
)

result = send_to_destination(AIRQO_API, measurements, target=EVENTS_ENDPOINT)
```

## The contract

`DestinationAdapter.send(data, target)` returns a `Result`.

- `target` names the place inside the destination, such as an API endpoint.
- `Result.error` is `None` when every part of the data was delivered.
- `send_to_destination()` raises a `ValueError` when no adapter is registered
  for the name.

## The AirQo API destination

`airqo_api_destination.py` posts measurements to the AirQo API. The DAG tasks
that send hourly measurements to the events endpoint use it.

- It posts the measurements in batches of `POST_EVENTS_BODY_SIZE` records,
  on `MAX_WORKERS` threads, with one post for each batch.
- It posts through `DataApi._request()`, which adds the credentials and
  writes a failed request to the log with the token removed.
- A failed post leaves the task as a success. The destination writes the
  number of failed batches to the log and returns it in
  `Result.data["failed_batches"]`, with `DELIVERY_FAILED` as the error.

## The BigQuery destination

`bigquery_destination.py` appends a table of pipeline data to a BigQuery
table. The NASA workflows use it for the raw measurements table.

- `target` is the full name of the BigQuery table.
- It loads through `BigQueryApi.load_data()`, which keeps the columns of the
  table schema, sets their types and removes repeated rows.
- A table of data without rows is a success, and the destination starts no
  load for it.
- A failed load raises, so the task fails. This differs from the AirQo API
  destination.

## How to add a destination

1. Create `my_destination.py` with a class that implements
   `DestinationAdapter.send()`. Use `airqo_api_destination.py` as the model.
2. Call `register_destination()` at the end of the module.
3. Import the module in `destinations/__init__.py`, so that the registration
   runs when the package loads.
4. Add a test that replaces the outgoing call and asserts what the
   destination sends.
