# HomeStepIn k6 Staging Load-Testing Suite

Tests progressive concurrency (`50 -> 100 -> 250 -> 500 -> 750 -> 1,000` VUs) against a staging instance.

## Safety
The script refuses to run against `*.onrender.com` unless `ALLOW_PROD_TARGET=true` is explicitly set. Always run against a dedicated staging environment.

## Usage

```bash
# Run full progressive ramp (50 -> 1,000 VUs)
k6 run -e BASE_URL=https://your-staging-host.example.com \
  -e CUSTOMER_TOKEN=<jwt> \
  -e PARTNER_TOKEN=<jwt> \
  -e ADMIN_TOKEN=<jwt> \
  backend/scripts/k6/load_test_suite.js

# Run a single stage (e.g. 500 VUs)
k6 run -e STAGE_PRESET=s500 -e BASE_URL=http://127.0.0.1:4001 backend/scripts/k6/load_test_suite.js
```
