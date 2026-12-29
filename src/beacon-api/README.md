# Beacon Service

> High-performance device management and performance analytics microservice for AirQo's air quality monitoring network.

[![Python 3.11](https://img.shields.io/badge/python-3.11-blue.svg)](https://www.python.org/downloads/release/python-3110/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.105.0-009688.svg)](https://fastapi.tiangolo.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-13+-336791.svg)](https://www.postgresql.org/)

## Overview

The Beacon Service is a comprehensive API for managing AirQo's air quality monitoring device fleet. It provides real-time device tracking, performance analytics, firmware management, and data quality metrics across the monitoring infrastructure.

### Key Features

- 📡 **Device Management** - Full lifecycle management for air quality monitors
- 📊 **Performance Analytics** - Hourly/daily metrics with data completeness tracking
- 🗂️ **AirQloud Clusters** - Logical grouping and performance aggregation
- 🔧 **Firmware OTA** - Over-the-air firmware distribution with version control
- 📦 **Inventory Tracking** - Stock management with audit history
- ⏰ **Scheduled Jobs** - Automated daily performance data collection

## Tech Stack

| Component | Technology |
|-----------|------------|
| Framework | FastAPI 0.105 |
| Runtime | Python 3.11 |
| Database | PostgreSQL 13+ with SQLModel ORM |
| Migrations | Alembic |
| Caching | Redis 5.0+ |
| Scheduler | APScheduler |
| Cloud Storage | Google Cloud Storage |
| Container | Docker (multi-stage build) |

## Quick Start

### Prerequisites

- Python 3.11+
- PostgreSQL 13+
- Redis (optional, for caching)
- Docker 20.10+ (for containerized deployment)

### Local Development

```bash
# Clone and navigate to the service
cd src/beacon-api

# Create virtual environment
python -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt

# Set up environment variables (see Configuration section)
cp .env.example .env

# Run the service
source venv/bin/activate
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
./entrypoint.sh uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

### Docker Deployment

```bash
# Build for staging (with hot reload)
docker build --target staging -t beacon-service:staging .

# Build for production
docker build --target production -t beacon-service:latest .

# Run container
docker run -d -p 8000:8000 --env-file .env beacon-service:latest
```

## Configuration

Configure via environment variables or `.env` file:

### Core Settings

| Variable | Description | Default |
|----------|-------------|---------|
| `POSTGRES_SERVER` | Database host | `localhost` |
| `POSTGRES_PORT` | Database port | `5432` |
| `POSTGRES_USER` | Database user | `airqo` |
| `POSTGRES_PASSWORD` | Database password | `airqo` |
| `POSTGRES_DB` | Database name | `beacon_db` |
| `REDIS_HOST` | Redis host | `localhost` |
| `REDIS_PORT` | Redis port | `6379` |
| `SECRET_KEY` | Application secret key | Required |
| `ENVIRONMENT` | Deployment environment | `development` |
| `DEBUG` | Enable debug mode | `True` |
| `LOG_LEVEL` | Logging level | `INFO` |
| `ENABLED_NETWORKS` | Comma-separated sensor manufacturers (networks) to mirror; empty = all | `` |
| `EXTERNAL_SYNC_ENABLED` | Backfill non-AirQo device readings after the nightly ThingSpeak sync | `True` |
| `EXTERNAL_FEED_POLL_MINUTES` | Minutes between live-feed polls of non-AirQo devices; 0 disables | `60` |
| `EXTERNAL_FEED_NETWORKS` | Networks whose registry adapter can serve a live reading | `airgradient,iqair` |
| `AIRGRADIENT_API_TOKEN` | AirGradient account token for direct history of privately shared devices | `` |
| `AIRGRADIENT_BASE_URL` | AirGradient public API base | `https://api.airgradient.com/public/api/v1` |

### Firmware & Storage Settings

| Variable | Description | Required |
|----------|-------------|----------|
| `ORG_TOKEN` | Organization token for firmware API | Yes (for firmware) |
| `GCS_BUCKET_NAME` | Google Cloud Storage bucket | Yes (for firmware) |
| `GOOGLE_APPLICATION_CREDENTIALS_JSON` | GCP service account JSON | Yes (for firmware) |

### Performance Thresholds

| Variable | Description | Default |
|----------|-------------|---------|
| `UPTIME_THRESHOLD_GOOD` | Good uptime percentage | `90.0` |
| `UPTIME_THRESHOLD_MODERATE` | Moderate uptime percentage | `70.0` |
| `DATA_COMPLETENESS_THRESHOLD_GOOD` | Good data completeness | `85.0` |
| `DATA_COMPLETENESS_THRESHOLD_MODERATE` | Moderate data completeness | `60.0` |

## API Reference

### Documentation

- **Swagger UI**: `/docs`
- **ReDoc**: `/redoc`
- **OpenAPI Schema**: `/openapi.json`

### Endpoints Overview

All API endpoints are available under the `/api/v1` prefix (recommended) but can also be accessed directly without it for backward compatibility or when the prefix is omitted.

#### Devices (`/api/v1/devices` or `/devices`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/devices/` | List devices with pagination, filtering, and search |
| `GET` | `/api/v1/devices/stats` | Comprehensive device statistics |
| `GET` | `/api/v1/devices/map-data` | Device locations with latest readings |
| `GET` | `/api/v1/devices/{device_id}` | Get specific device details |

#### Networks / Sensor Manufacturers (`/api/v1/networks`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/networks/` | List networks (airqo, airgradient, iqair, metone ...) with per-network device counts; `group=` scopes counts to an organisation, `only_with_devices=true` drops empty ones |
| `POST` | `/api/v1/networks/sync` | Mirror the platform's networks list into `sync_network` |
| `POST` | `/api/v1/networks/profiles/seed` | Seed per-manufacturer device profiles (with diagnostic component models) and assign them to devices |
| `GET` | `/api/v1/networks/profiles` | Manufacturer profiles and their diagnostic readiness |
| `POST` | `/api/v1/data-sync/sync-external` | Backfill readings for non-AirQo devices (direct manufacturer history, then analytics raw-data) |
| `POST` | `/api/v1/data-sync/poll-external-feeds` | Store the latest reading of every non-AirQo device from the registry's live feed |

See [docs/MULTI_MANUFACTURER_DEVICES.md](docs/MULTI_MANUFACTURER_DEVICES.md) for how devices from other manufacturers are represented.
Readings for those devices are keyed by registry device id rather than a ThingSpeak channel, so use the device `_id` with `/data-sync/raw?channel_id=` when inspecting them.

#### AirQlouds (`/api/v1/airqlouds`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/airqlouds/` | List AirQloud clusters with device counts |
| `POST` | `/api/v1/airqlouds/` | Create new AirQloud |
| `GET` | `/api/v1/airqlouds/{id}` | Get AirQloud details |
| `POST` | `/api/v1/airqlouds/{id}/devices` | Add devices to AirQloud |

#### Performance (`/api/v1/performance`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/performance/devices` | Query device performance metrics |
| `POST` | `/api/v1/performance/airqlouds` | Query AirQloud performance metrics |

#### Firmware (`/api/v1/firmware`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/firmware/upload` | Upload new firmware (requires ORG_TOKEN) |
| `GET` | `/api/v1/firmware/` | List available firmware versions |
| `GET` | `/api/v1/firmware/{id}/download` | Download firmware binary |
| `DELETE` | `/api/v1/firmware/{id}` | Delete firmware version |

#### Device access (`/api/v1/device-access`)
Called by devices themselves. On staging, the gateway lets this path through without a sign-in or API token. Production's gateway does not yet, so requests there also need an AirQo API token. On both, Beacon checks every request: the device sends its number (ThingSpeak channel ID) in `X-Device-Number` and its read key in `X-Device-Key`, and only gets answers about itself. A wrong key and an unknown device both get 401; repeated failures get 429 with `Retry-After`. Add new device routes to this router so they get the same check.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/device-access/firmware` | The firmware assigned to this device (its target firmware), or null |
| `GET` | `/api/v1/device-access/firmware/download` | Download that firmware. `file_type` is `bin`, `hex` or `bootloader`; 409 if `firmware_version` is no longer the assigned one |
| `POST` | `/api/v1/device-access/firmware` | Report the version this device runs. Answers like the `GET` |
| `POST` | `/api/v1/device-access/data` | Save this device's readings, metadata and config |

`POST /device-access/firmware` takes `{"firmware_version": "esp32-ota-sample-2"}`, spelled as in Beacon. A device sends it after every start, so Beacon hears about a finished update and about one that was rolled back. The version it ran before moves to `previous_firmware`, and the update shows as installed once the reported version matches the assigned one. The assigned version doesn't change. A version that was never uploaded to Beacon is saved too. Sending the same version again changes nothing. 422 means the version is missing, longer than 100 characters or not plain text.

`POST /device-access/data` takes any or all of three groups, and saves everything in the request or nothing:

```json
{
  "created_at": "2026-12-29T09:00:00Z",
  "field_data": {"field1": 21.4, "field2": 30.1, "field7": 3.9},
  "metadata": {"metadata1": "v5.2"},
  "config_data": {"config1": 120}
}
```

- `created_at` is optional (ISO 8601 or Unix seconds; the time of arrival when left out). It can be up to 14 days old, so a device can send readings it held while offline. Sending a reading again with the same `created_at` replaces it.
- `field_data` takes `field1` to `field20`. `field8` may instead be the comma-separated list sent to ThingSpeak, which fills `field8` to `field20`. A value that isn't a number is stored as empty.
- `metadata` takes `metadata1` to `metadata15` and `config_data` takes `config1` to `config10`, as text of up to 100 characters. Each request adds a new dated row holding only what was sent, and Beacon uses the newest config row, so send every config value each time.
- 201 returns how many values were saved from each group. 422 says which name or value is wrong. 413 means the body is over 16 KB.
- The readings join the ones synced from ThingSpeak, in the same averages. Send each reading to one or the other, or it counts twice.

#### Data Management (`/api/v1/data`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/data/metadata` | Update device metadata |
| `POST` | `/api/v1/data/configs` | Update device configurations |
| `GET` | `/api/v1/data/field-values` | Get device field values |

#### Categories (`/api/v1/categories`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/categories/` | List all device categories |
| `POST` | `/api/v1/categories/` | Create new category |
| `GET` | `/api/v1/categories/{name}` | Get category with associated devices |

#### Inventory (`/api/v1/items-stock`)
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/items-stock/` | List inventory items with filtering |
| `POST` | `/api/v1/items-stock/` | Create inventory item |
| `PATCH` | `/api/v1/items-stock/{id}` | Update stock quantity |
| `GET` | `/api/v1/items-stock/{id}/history` | Get stock movement history |

### Health Checks

| Endpoint | Description |
|----------|-------------|
| `GET /` | Service info and status |
| `GET /health` | Basic health check |
| `GET /ready` | Readiness probe with dependency checks |

## Project Structure

```
beacon-api/
├── app/
│   ├── main.py              # FastAPI application entry point
│   ├── deps.py              # Dependency injection
│   ├── configs/
│   │   ├── settings.py      # Configuration management
│   │   └── database.py      # Database connection & migrations
│   ├── models/              # SQLModel data models
│   ├── crud/                # Database operations
│   ├── routes/              # API route handlers
│   └── utils/               # Helper functions & background tasks
├── cronjobs/
│   ├── performance_jobs/    # ThingSpeak data fetchers
│   └── field_data_jobs/     # Field data collection jobs
├── postgres/
│   ├── init/                # Initial database setup
│   └── migrations/          # SQL migration scripts
├── scheduler.py             # APScheduler job definitions
├── Dockerfile               # Multi-stage Docker build
├── requirements.txt         # Python dependencies
└── alembic.ini              # Alembic configuration
```

## Background Jobs

The service includes scheduled jobs for automated data collection:

```bash
# Run the scheduler (executes daily at 4:00 AM)
python scheduler.py
```

### Scheduled Tasks

| Job | Schedule | Description |
|-----|----------|-------------|
| `daily_airqloud_fetch` | 04:00 AM daily | Fetch 14-day performance data for all AirQlouds |

## Database Migrations

```bash
# Generate new migration
alembic revision --autogenerate -m "description"

# Apply migrations
alembic upgrade head

# Rollback one version
alembic downgrade -1
```

## Development

### Code Quality

```bash
# Format code
black app/

# Sort imports
isort app/

# Lint
flake8 app/

# Type checking
mypy app/
```

### Testing

```bash
# Run tests
pytest

# With coverage
pytest --cov=app --cov-report=html
```

## Security Considerations

> ⚠️ **Production Deployment Notes**

- **Authentication**: Currently no authentication. Implement via API gateway with TLS termination for production.
- **Rate Limiting**: Not implemented. Add rate limiting at gateway level to prevent abuse.
- **CORS**: Configured to allow all origins (`*`). Restrict in production.

## Troubleshooting

### Common Issues

**Database Connection Failed**
```bash
# Check PostgreSQL is running
pg_isready -h localhost -p 5432

# Verify credentials
psql -h localhost -U airqo -d beacon_db
```

**Redis Connection Failed**
```bash
# Check Redis is running
redis-cli ping
```

**Migration Errors**
```bash
# Check current migration state
alembic current

# Force migration state
alembic stamp head
```

## Related Documentation

- [API Endpoints Reference](API_ENDPOINTS.md) - Detailed endpoint documentation
- [Changelog](CHANGELOG.md) - Release history, database migrations, and features

## License

Proprietary - AirQo Hardware

## Support

Internal service - Contact the hardware team for support.