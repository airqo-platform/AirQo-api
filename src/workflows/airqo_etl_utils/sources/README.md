# Data-source adapters

An adapter is one class that reads one external data provider. Each adapter
registers itself under a network key, which is usually a `DeviceNetwork`
value, and `fetch_from_adapter()` or `get_adapter()` finds it by that key.

```python
from airqo_etl_utils.sources import fetch_from_adapter
from airqo_etl_utils.constants import DeviceNetwork

result = fetch_from_adapter(DeviceNetwork.AIRBEAM, device=device, dates=dates)
error = result.error
records = (result.data or {}).get("records", [])
```

## The contract

`DataSourceAdapter.fetch(device, dates, resolution)` returns a `Result`.

- `Result.data` is `{"records": [...], "meta": {...}}`. The records are the
  rows of the provider, and some adapters add fields to them: the AirBeam
  adapter adds `pollutant` and `device_id`.
- `Result.error` is `None` or a message. The Failures section gives the
  values that each kind of adapter sets.
- A result can hold records and an error together. When a date window
  fails, the records of the other windows stay in the result.
- `Result.data` is `None` when an adapter raises inside
  `fetch_from_adapter()`, and when the TAHMO adapter fails.
  `fetch_from_adapter()` writes the kind of the error to the log.
- `fetch_from_adapter()` raises a `ValueError` when no adapter is registered
  for the network.

An adapter implements the contract in one of two ways.

1. **The adapter implements `_fetch_page()`.** Use this way for a provider
   that is read one `(start, end)` date window at a time. The base class runs
   the loop over the windows. It skips a window that fails and reads the
   remaining windows.
   - `_fetch_page(device, start, end, resolution, records)` adds the records
     of one window to `records` and returns the provider metadata, or `None`.
     The records that a window adds before it fails stay in the result.
   - `_pre_fetch()` checks the inputs once before the first window. A
     returned `Result` ends the fetch.
   - `airnow_adapter.py`, `airbeam_adapter.py`, `thingspeak_adapter.py` and
     `purpleair_adapter.py` work this way.
2. **The adapter overrides `fetch()`.** Use this way for a provider that
   does not fit the loop over date windows, such as an endpoint that returns
   only the latest reading (`airgradient_adapter.py`), an endpoint that
   takes a fixed range in place of dates (`lamata_adapter.py`), a file
   download (`nomads_adapter.py`, `cams_cds_adapter.py`) or a provider that
   is read one sensor at a time (`plumelabs_adapter.py`).

`lamata_adapter.py` also has `fetch_devices()`, which returns the devices
that Lamata lists in a `Result`. A caller reaches it through
`get_adapter(DeviceNetwork.LAMATA)`. The workflows take the Lamata devices
from the AirQo device registry, as they take the devices of every network.

`airqo_metadata_adapter.py` reads the devices, sites, grids, cohorts and
AirQlouds of the AirQo device registry. The caller names the kind with a
`MetaDataType` value, and can give a `params` filter for devices.
`fetch_registry_metadata()` in the same module returns the records and raises
when the registry call failed.

## Record models

A source record model in `schemas/records.py` names the fields that the
pipeline needs from the records of one provider. `SOURCE_RECORD_MODELS` holds
the models for ThingSpeak, AirGradient, IQAir, Lamata and TAHMO.

`fetch_from_adapter()` compares the first records of each fetch with the
model of the network. A record that differs gives one warning in the log, and
the records stay as they are. The ThingSpeak, AirGradient, IQAir, Lamata and
TAHMO fetches go through `fetch_from_adapter()`, so the check runs for them.

## Failures

`DataSourceAdapter.FETCH_FAILED` and `DataSourceAdapter.NO_DATA` are two
values of `Result.error`. These adapters set them, so a caller can tell a
failed fetch from an empty one:

- The base class loop (AirNow, AirBeam, ThingSpeak, PurpleAir). The error is
  `FETCH_FAILED` when every window failed, `NO_DATA` when no window found
  records, and `None` when the loop found records.
- The PlumeLabs adapter. A measures record holds `device_number`,
  `device_id` and `data`, and a positions record holds `device_number` and
  `positions`. The error is `FETCH_FAILED` when the sensor list
  failed or every sensor request failed, `NO_DATA` when no sensor has data,
  and `None` when at least one sensor has data. It writes each failed sensor
  request to the log.
- The AirGradient adapter. For a device that requires authentication, it
  skips a failed window, writes it to the log and keeps the records of the
  other windows. The error is `FETCH_FAILED` when every window failed, and
  `NO_DATA` when the windows gave no records. For a public device, the error
  is `FETCH_FAILED` when its one request failed, and the adapter writes the
  failure to the log.
- The AirQo registry adapter. The error is `FETCH_FAILED` when the registry
  call failed, and `NO_DATA` when the registry has no records of the kind.
- The IQAir, OpenWeather, MET Norway and Earth Engine adapters. The error is
  `FETCH_FAILED` when the request failed. The IQAir, MET Norway and Earth
  Engine adapters set `NO_DATA` when the request gave no records, and the
  OpenWeather adapter sets the text "Missing coordinates" for a place
  without coordinates.
- The Lamata adapter. The error is `FETCH_FAILED` when the request failed,
  and `NO_DATA` when the device has no readings in the time frame or the
  time frame starts more than 30 days back. A failed sign-in is not tried
  again in the same run.
  After a failed sign-in, the adapter writes one line to the log and gives
  `FETCH_FAILED` for each Lamata device of the run without a request.

The other adapters report a failure in other ways:

- An adapter that overrides `fetch()`, such as TAHMO, NOMADS, CAMS and
  BigQuery, sets its own error text.

A caller of an adapter that sets the two values applies this rule:

- An empty result is a success.
- One run fetches the devices of several providers. A failed request, or a
  provider without data, leaves the task a success, and the data of the
  other devices stays.
- The adapter or the extraction writes each failed request to the log.
- The device extraction sends no request for a device without the
  identifier of its provider: the device number for AirQo, AirGradient and
  Lamata, and the address for IQAir.

## Settings and authentication

- `IntegrationConfig` in `config_models.py` is the typed form of one network
  block in `INTEGRATION_DETAILS`. It gives every field a default value and
  holds the credentials as `SecretStr` values, which do not show in a log.
  The AirNow, AirBeam, AirGradient, TAHMO, PurpleAir, PlumeLabs and Lamata
  adapters read their settings through it.
- `AuthHeaderBuilder.build()` in `utils/auth/headers.py` adds the credentials
  of a network to the request headers or to the query parameters. It handles
  AirQo, TAHMO, AirNow, AirGradient and PurpleAir. The AirGradient adapter asks for the
  token only for a device that requires authentication.
- The Lamata adapter signs in itself. It exchanges the API key for a bearer
  token that is valid for one hour, and it keeps the token in the Airflow
  Variable `lamata_access_token`, so the devices of a run and the runs of
  one hour share one sign-in. When Lamata refuses a token, the adapter takes
  the newer token of the Variable or signs in once, and repeats the request
  once.
- Lamata gives its times in the local time of Lagos. The adapter returns
  them in UTC.
- The resolution of the workflow selects the Lamata endpoint through the
  `lamata` entry of `DATA_RESOLUTION_MAPPING`. The raw data workflow passes
  `raw` and reads the details endpoint: one current reading for each device,
  with the time of the reply as its time. Every other resolution reads the
  history endpoint, which takes a range and no dates, so the adapter asks
  the shortest range that holds the start of the time frame (`24h`, `7d` or
  `1m`) and keeps the readings of the time frame.

## How to add an adapter

1. Add the block of the provider to `INTEGRATION_DETAILS` in `config.py`
   (`url`, `auth`, `secret`, `endpoints`, `extras`). Read each secret from an
   environment variable.
2. Create `my_provider_adapter.py`. Use `airnow_adapter.py` as the model: it
   builds an `IntegrationConfig` and an `HttpClient` in `__init__`, implements
   `_fetch_page()`, and calls `register_adapter()` at the end of the module.
3. If the provider has a new authentication scheme, add a handler to
   `AuthHeaderBuilder`.
4. Import the module in `sources/__init__.py`, so that the registration runs
   when the package loads. If the adapter needs an input other than the
   `device` dictionary, add a branch to `fetch_from_adapter()` in
   `registry.py`.
5. Add a test class to `tests/test_data_sources.py`. Replace
   `HttpClient.get_json` and the `configuration` of the adapter module, and
   assert the outgoing address, the parameters and the `Result`.

`HttpClient` retries the GET and DELETE requests of every adapter and
applies a timeout. The Lamata adapter turns off the retries of
`HttpClient`, because Lamata counts each request against an hourly limit.
The adapter repeats a request only after Lamata refuses the token.
