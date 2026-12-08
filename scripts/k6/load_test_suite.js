import http from 'k6/http';
import ws from 'k6/ws';
import { check, group, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4001';
const WS_URL = __ENV.WS_URL || BASE_URL.replace(/^http/, 'ws') + '/ws';
const CUSTOMER_TOKEN = __ENV.CUSTOMER_TOKEN || '';
const PARTNER_TOKEN = __ENV.PARTNER_TOKEN || '';
const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || '';

if (BASE_URL.includes('onrender.com') && __ENV.ALLOW_PROD_TARGET !== 'true') {
  throw new Error('Refusing to run k6 load test against Render production without ALLOW_PROD_TARGET=true');
}

const errorRate = new Rate('http_errors');
const catalogueLatency = new Trend('catalogue_latency_ms');
const bookingLatency = new Trend('booking_latency_ms');

const STAGE_PRESET = __ENV.STAGE_PRESET || 'full';

const STAGES_BY_PRESET = {
  smoke: [{ duration: '15s', target: 10 }, { duration: '15s', target: 0 }],
  s50: [{ duration: '30s', target: 50 }, { duration: '1m', target: 50 }, { duration: '15s', target: 0 }],
  s100: [{ duration: '30s', target: 100 }, { duration: '1m', target: 100 }, { duration: '15s', target: 0 }],
  s250: [{ duration: '45s', target: 250 }, { duration: '2m', target: 250 }, { duration: '30s', target: 0 }],
  s500: [{ duration: '1m', target: 500 }, { duration: '2m', target: 500 }, { duration: '30s', target: 0 }],
  s750: [{ duration: '1m', target: 750 }, { duration: '2m', target: 750 }, { duration: '30s', target: 0 }],
  s1000: [{ duration: '1m', target: 1000 }, { duration: '2m', target: 1000 }, { duration: '30s', target: 0 }],
  full: [
    { duration: '30s', target: 50 },
    { duration: '1m', target: 100 },
    { duration: '1m', target: 250 },
    { duration: '1m30s', target: 500 },
    { duration: '1m30s', target: 750 },
    { duration: '1m30s', target: 1000 },
    { duration: '30s', target: 0 },
  ],
};

export const options = {
  stages: STAGES_BY_PRESET[STAGE_PRESET] || STAGES_BY_PRESET.full,
  thresholds: {
    http_req_duration: ['p(50)<200', 'p(95)<500', 'p(99)<1200'],
    http_errors: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

function authHeaders(token) {
  return token
    ? { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    : { headers: { 'Content-Type': 'application/json' } };
}

export default function () {
  group('health_and_ready', () => {
    const h = http.get(`${BASE_URL}/health`);
    const r = http.get(`${BASE_URL}/ready`);
    const ok = check(h, { 'health 200': (res) => res.status === 200 }) &&
               check(r, { 'ready 200': (res) => res.status === 200 });
    errorRate.add(!ok);
  });

  group('service_catalogue_and_details', () => {
    const res = http.get(`${BASE_URL}/api/services`);
    catalogueLatency.add(res.timings.duration);
    const ok = check(res, { 'services 200': (r) => r.status === 200 });
    errorRate.add(!ok);

    if (ok) {
      const body = res.json();
      const first = body?.services?.[0];
      if (first && first.id) {
        const detail = http.get(`${BASE_URL}/api/services/${first.id}/ratings`);
        check(detail, { 'service ratings 200': (r) => r.status === 200 });
      }
    }
  });

  if (CUSTOMER_TOKEN) {
    group('customer_bookings_and_history', () => {
      const hist = http.get(`${BASE_URL}/api/bookings`, authHeaders(CUSTOMER_TOKEN));
      const ok = check(hist, { 'customer bookings 200': (r) => r.status === 200 });
      errorRate.add(!ok);

      if (__ENV.ENABLE_WRITE_BOOKING === 'true' && Math.random() < 0.2) {
        const payload = JSON.stringify({
          service: __ENV.TEST_SERVICE_NAME || 'AC Service & Repair',
          date: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
          time: '10:00 AM',
          address: 'Cantonment, Tiruchirappalli',
          latitude: 10.805,
          longitude: 78.6856,
          idempotencyKey: `k6_${__VU}_${__ITER}_${Date.now()}`,
        });
        const created = http.post(`${BASE_URL}/api/bookings`, payload, authHeaders(CUSTOMER_TOKEN));
        bookingLatency.add(created.timings.duration);
        check(created, { 'booking create 200/201/400': (r) => [200, 201, 400].includes(r.status) });
      }
    });
  }

  if (PARTNER_TOKEN) {
    group('partner_jobs_and_tracking_ws', () => {
      const jobs = http.get(`${BASE_URL}/api/worker/jobs`, authHeaders(PARTNER_TOKEN));
      check(jobs, { 'partner jobs 200': (r) => r.status === 200 });

      if (Math.random() < 0.1) {
        ws.connect(WS_URL, {}, (socket) => {
          socket.on('open', () => {
            socket.send(JSON.stringify({ type: 'auth', token: PARTNER_TOKEN }));
            socket.setTimeout(() => socket.close(), 1000);
          });
        });
      }
    });
  }

  if (ADMIN_TOKEN && Math.random() < 0.1) {
    group('admin_dashboard', () => {
      const stats = http.get(`${BASE_URL}/api/admin/bookings/stats`, authHeaders(ADMIN_TOKEN));
      check(stats, { 'admin stats 200': (r) => r.status === 200 });
    });
  }

  sleep(1);
}
