# Device Registry Microservice.

[![Code Coverage](https://github.com/airqo-platform/AirQo-api/actions/workflows/codecov.yml/badge.svg)](https://github.com/airqo-platform/AirQo-api/actions/workflows/codecov.yml)
[![codecov](https://codecov.io/gh/airqo-platform/AirQo-api/branch/staging/graph/badge.svg)](https://codecov.io/gh/airqo-platform/AirQo-api)
[![Passing Tests](https://img.shields.io/badge/tests%20passing-791%20%E2%80%94%20100%25-brightgreen)](#running-tests)
[![Failing Tests](https://img.shields.io/badge/tests%20failing-0%20%E2%80%94%200%25-brightgreen)](#running-tests)

Device Registry manages devices, sites, events, grids, cohorts, and the activities that occur within a monitoring network. It is the central registry for all physical and logical entities in the AirQo platform.

It follows the Model-View-Controller (MVC) architectural pattern and exposes a REST API on `/api/v2/devices`.

## Folder Structure

```text
.
├── bin
│   └── jobs          # 36 scheduled background jobs (cron)
├── config
│   ├── environments  # per-environment constants
│   └── global        # shared config (log4js, cloudinary, database, redis)
├── controllers       # request handlers (one per resource)
├── models            # Mongoose schemas
├── routes
│   ├── v1            # legacy routes (read-only, no new development)
│   └── v2            # active routes (25 route files)
├── utils
│   ├── common        # shared helpers (date, distance, generate-filter, etc.)
│   ├── messaging     # Kafka / notification utilities
│   ├── readings      # readings-specific transform helpers
│   ├── scripts       # one-off migration scripts
│   └── shared        # cross-cutting utilities (logging wrapper, etc.)
└── validators
    ├── common        # reusable validation chains
    └── shared        # shared validator helpers
```

For detailed naming conventions see [CODEBASE_STRUCTURE.md](CODEBASE_STRUCTURE.md).

## Features

- **Device Management** — create, edit, delete, and bulk-update devices; track deployment type, online status, and primary-device designation.
- **Site Management** — manage monitoring sites with admin-level tagging, duplicate-field detection, and metadata backfill.
- **Event / Measurement Management** — ingest, store, and query air-quality measurements; feed ThingSpeak and downstream consumers via Kafka.
- **Grid Management** — geospatial grid creation and flag maintenance; representative-site computation.
- **Cohort Management** — logical groupings of devices; cohort snapshots and private-cohort alerting.
- **Network Management** — network creation requests, coverage tracking, status monitoring, and uptime reporting.
- **Activity Monitoring** — log site and device activities; daily activity summaries.
- **Health Tips** — manage air-quality health tips tied to AQI ranges; periodic coverage checks.
- **Know Your Air (KYA)** — lessons, quizzes, questions, tasks, and per-user progress tracking.
- **Learn** — structured courses, units, lessons, and guest-session management.
- **Forecasts** — store and serve device-level air-quality forecasts.
- **Readings** — pre-aggregated best air-quality, worst-site, hourly, and nearest-site queries.
- **SDG Metrics** — annual PM2.5 population-weighted exposure metrics aligned to SDG 11.6.2.
- **Uptime Monitoring** — per-device and per-network uptime calculation and reporting.
- **Feeds** — ThingSpeak channel feed proxying and aggregation.
- **Honeypot** — catches and logs unrecognised API probes for security visibility.

## Technical Stack

| Layer            | Technology                                      |
| ---------------- | ----------------------------------------------- |
| Runtime          | Node.js ≥ 18 with Express.js                    |
| Database         | MongoDB (CQRS: separate command / query URIs)   |
| Cache            | Redis                                           |
| Messaging        | Apache Kafka                                    |
| Background jobs  | node-cron (36 scheduled jobs)                   |
| Authentication   | AirQo JWT tokens (`Authorization: JWT <token>`) |
| Coverage         | nyc + lcov → Codecov                            |
| Containerisation | Docker                                          |
| Orchestration    | Kubernetes                                      |

## Getting Started

### Prerequisites

- Node.js ≥ 18
- npm
- MongoDB (local or remote — set `MONGO_URI` / `COMMAND_MONGO_URI` / `QUERY_MONGO_URI`)
- Redis (set `REDIS_SERVER` and `REDIS_PORT`; for Sentinel, set `REDIS_USE_SENTINEL=true`, `REDIS_HOST`, `REDIS_PORT=26379`, and optionally `REDIS_SENTINEL_MASTER`, `REDIS_PASSWORD`, `REDIS_SENTINEL_PASSWORD`, `REDIS_DB`)
- Kafka broker (optional — required for measurement ingestion)

### Running Locally

1. **Clone the repository**

   ```bash
   git clone https://github.com/airqo-platform/AirQo-api.git
   ```

2. **Navigate to the microservice directory**

   ```bash
   cd AirQo-api/src/device-registry
   ```

3. **Install dependencies**

   ```bash
   npm install
   ```

4. **Set up your local environment**

   ```bash
   cp .env.development.template.json .env.development.json
   ```

   Open `.env.development.json` and fill in the required values before starting the service.

5. **Run the service**

   ```bash
   npm run dev
   ```

   The service starts on port `3000` by default and mounts all routes under `/api/v2/devices`.

### Running Tests

```bash
npm test
```

This runs the unit-test suite under `nyc` and writes an lcov coverage report to `coverage/lcov.info`. Coverage is uploaded to Codecov automatically in CI.

**Last recorded test run:**

| Result     | Count | Percentage |
| ---------- | ----- | ---------- |
| ✅ Passing | 791   | 100%       |
| ❌ Failing | 0     | 0%         |
| ⏭ Pending  | 291   | —          |

### Running with Docker

1. **Build the Docker image**

   ```bash
   docker build --target=<TARGET_STAGE> -t <IMAGE_NAME> .
   ```

2. **Run the Docker container**

   ```bash
   docker run -d --name <CONTAINER_NAME> -p <host-port>:<container-port> <IMAGE_NAME>
   ```

## Deployment

This project uses Kubernetes for container orchestration.

1. **Build the image**

   ```bash
   docker build --target=<TARGET_STAGE> -t <IMAGE_NAME> .
   ```

2. **Push to a container registry**

3. **Reference the image in your Kubernetes manifests**

In CI:

- **Staging** deploys automatically when a push to the `staging` branch (usually a merged PR) changes files under `src/device-registry/` or `k8s/device-registry/`. A merge that touches no device-registry files does not redeploy it.
- **Production** deploys are started manually.

## API Overview

All active endpoints are served under `/api/v2/devices`. Key resource groups:

| Path             | Description                         |
| ---------------- | ----------------------------------- |
| `/activities`    | Device and site activity logs       |
| `/sites`         | Monitoring site management          |
| `/events`        | Raw measurement ingestion and query |
| `/readings`      | Pre-aggregated air-quality queries  |
| `/grids`         | Geospatial grid management          |
| `/cohorts`       | Device cohort management            |
| `/networks`      | Network management and status       |
| `/tips`          | Health tips                         |
| `/kya`           | Know Your Air content               |
| `/learn`         | Structured learning courses         |
| `/forecasts`     | Device-level forecasts              |
| `/uptime`        | Device and network uptime           |
| `/sdg/pm-annual` | SDG 11.6.2 PM2.5 metrics            |
| `/locations`     | Location registry                   |
| `/metadata`      | Cross-resource metadata lookups     |

### API documentation (OpenAPI)

The full API reference is generated from the code into [`docs/openapi.json`](docs/openapi.json) (OpenAPI 3.0). Never edit that file by hand: request parameters and bodies come from the express-validator rules, and success responses come from the controllers and the models.

**Adding or changing an endpoint:**

1. Write the route, validators and controller as usual. The docs are only as good as the validators, so validate every input. For responses, use the usual `{ success: true, message, <key>: data }` shape.
2. Run `npm run openapi:generate` and commit `docs/openapi.json`. If you skip this, the **OpenAPI spec (device-registry)** check does it for you on PRs from branches in this repository by pushing a regeneration commit (pull before pushing again). On PRs from forks it fails and tells you to run the command.
3. If the check reports that a new endpoint has an undocumented response or input, either make the code readable to the generator (add validators, return the usual JSON shape) or describe it in [`docs/openapi.overrides.json`](docs/openapi.overrides.json). Use overrides for things like file uploads or CSV downloads.

`npm run openapi:check` tells you locally whether the committed spec is current.

## Contributing

We welcome contributions. Please see our [Contributing Guide](CONTRIBUTING.md) for details.

## License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
