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
- `Result.error` is `None` when the destination accepted every write.
- `send_to_destination()` raises a `ValueError` when no adapter is registered
  for the name.

## The AirQo API destination

`airqo_api_destination.py` posts measurements to the AirQo API. The DAG tasks
that send hourly measurements to the events endpoint use it.

- It posts the measurements in batches of `POST_EVENTS_BODY_SIZE` records,
  on `MAX_WORKERS` threads, with one post for each batch.
- It posts through `DataApi._request()`, which adds the credentials and
  writes a failed request to the log with the token removed.
- A batch counts as delivered when the API answers. The destination writes
  the answer of the API for each batch to the log.
- A failed post leaves the task as a success. The destination writes the
  number of failed batches to the log and returns it in
  `Result.data["failed_batches"]`, with `DELIVERY_FAILED` as the error.

## The BigQuery destination

`bigquery_destination.py` writes a table of pipeline data to a BigQuery
table. Most workflows that append, reload or merge a BigQuery table use it.
These writes go around the destination: the AirQlouds-sites link task and
the devices summary task write through `BigQueryApi` directly, the update of
the computed metadata runs its own update statement, the quality checks
insert their results through the BigQuery client, and the site forecast
writer in `ml_utils.py` calls `BigQueryApi.load_data()` with an overwrite.

- `target` is the full name of the BigQuery table.
- `mode` selects the write. `APPEND` is the default, and it adds the rows.
  `RELOAD` deletes the rows of a time range and then adds the rows. The time
  range is the `start_date_time` and `end_date_time` of the caller when both
  are given, and the first and last time of the data otherwise.
- `APPEND` loads through `BigQueryApi.load_data()`, which keeps the columns
  of the table schema, sets their types and removes repeated rows.
- `RELOAD` writes through `BigQueryApi.reload_data()` and passes its keyword
  arguments on, such as `start_date_time` and `end_date_time`. A failed
  delete starts no load.
- `MERGE` serves the metadata tables. It takes `component`, a `MetaDataType`
  value that names the kind of metadata. The destination passes the data to
  the merge function of that kind in `BigQueryApi`, which reads the table,
  merges the rows and replaces the table.
- A table of data without rows is a success for `APPEND` and for `RELOAD`.
  The destination starts no load for it, and a `RELOAD` starts no delete, so
  the rows of the table stay. An overwrite through `BigQueryApi.load_data()`
  without rows raises a `ValueError`.
- A failed write raises, so the task fails. This differs from the AirQo API
  destination.

## The Kafka destination

`kafka_destination.py` publishes a table of pipeline data to a Kafka topic.
The tasks that publish measurements and devices use it.

- `target` is the name of the Kafka topic.
- It publishes through `MessageBrokerUtils.publish_to_topic()`, which builds
  the producer, groups the rows into messages of at most 1 MB under the key
  `data`, adds the format number of the message as `schema_version`, and
  flushes at the end of each send round.
- `column_key` names a column. With it, each row is one message, and the
  value of the column is the key of the message.
- `record_model` names a record model. With it, the destination compares the
  first rows with the model and writes one warning for a difference. The
  rows are published as they are.
- `group_by` names a column. With it, the rows of one value of the column
  share a message, and a group above 1 MB goes out as several messages. The
  hourly measurement publishes group by `timestamp`, so one message carries
  one hour. The raw readings publish groups by `device_name`, so one message
  carries the readings of one device.
- The publisher writes each message that the producer refuses or that the
  broker reports as undelivered to the log, and sends only those messages
  again, up to `RESEND_ATTEMPTS` times. A message that stays undelivered
  fails the task at once, because a task retry sends every message again.

## How to add a destination

1. Create `my_destination.py` with a class that implements
   `DestinationAdapter.send()`. Use `airqo_api_destination.py` as the model.
2. Call `register_destination()` at the end of the module.
3. Import the module in `destinations/__init__.py`, so that the registration
   runs when the package loads.
4. Add a test that replaces the outgoing call and asserts what the
   destination sends.
