# OTEL Demo

```javascript
const FrontendTracer = async () => {
  const { ZoneContextManager } = await import("@opentelemetry/context-zone");
  let resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: NEXT_PUBLIC_OTEL_SERVICE_NAME,
  });
  const detectedResources = detectResources({ detectors: [browserDetector] });
  resource = resource.merge(detectedResources);
  const provider = new WebTracerProvider({
    resource,
    spanProcessors: [
      new SessionIdProcessor(),
      new BatchSpanProcessor(
        new OTLPTraceExporter({
          url:
            NEXT_PUBLIC_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
            "http://localhost:4318/v1/traces",
        }),
        {
          scheduledDelayMillis: 500,
        },
      ),
    ],
  });
  const contextManager = new ZoneContextManager();
  provider.register({
    contextManager,
    propagator: new CompositePropagator({
      propagators: [
        new W3CBaggagePropagator(),
        new W3CTraceContextPropagator(),
      ],
    }),
  });
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      getWebAutoInstrumentations({
        "@opentelemetry/instrumentation-fetch": {
          propagateTraceHeaderCorsUrls: /.*/,
          clearTimingResources: true,
          applyCustomAttributesOnSpan(span) {
            span.setAttribute("app.synthetic_request", IS_SYNTHETIC_REQUEST);
          },
        },
      }),
    ],
  });
};
```

Step-by-Step Breakdown

1. Resource Setup

```javascript
jslet resource = resourceFromAttributes({ [ATTR_SERVICE_NAME]: NEXT_PUBLIC_OTEL_SERVICE_NAME });
const detectedResources = detectResources({ detectors: [browserDetector] });
resource = resource.merge(detectedResources);
```

- Creates a resource (metadata about your app) with a service name from an env variable
- browserDetector auto-detects browser environment info (user agent, URL, etc.) and merges it in

2. Tracer Provider & Span Processors

```javascript
const provider = new WebTracerProvider({
  resource,
  spanProcessors: [new SessionIdProcessor(), new BatchSpanProcessor(...)]
});
```

- WebTracerProvider is the core OTel engine for browsers
- SessionIdProcessor — a custom processor, likely tagging every span with a session ID for user-level tracing
- BatchSpanProcessor — buffers spans and sends them in batches every 500ms to the OTLP collector endpoint (defaulting to localhost:4318)

3. Context Manager

```javascript
const { ZoneContextManager } = await import("@opentelemetry/context-zone");
const contextManager = new ZoneContextManager();
```

- Dynamically imported (likely to avoid SSR issues in Next.js)
- Uses Zone.js to maintain trace context across async operations (promises, setTimeout, etc.) in the browser

4. Propagators

```javascript
propagator: new CompositePropagator({
  propagators: [new W3CBaggagePropagator(), new W3CTraceContextPropagator()],
});
```

- These inject/extract trace headers (traceparent, tracestate, baggage) into HTTP requests so traces can be correlated across frontend → backend → microservices

5. Auto-Instrumentation

```javascript
getWebAutoInstrumentations({
  "@opentelemetry/instrumentation-fetch": {
    propagateTraceHeaderCorsUrls: /.*/,
    clearTimingResources: true,
    applyCustomAttributesOnSpan(span) {
      span.setAttribute("app.synthetic_request", IS_SYNTHETIC_REQUEST);
    },
  },
});
```

- Auto-instruments fetch calls — every HTTP request gets a trace span automatically
- propagateTraceHeaderCorsUrls: /._/ — injects trace headers on all CORS requests (the ._ regex matches everything)
- clearTimingResources: true — cleans up PerformanceResourceTiming entries after reading them
- applyCustomAttributesOnSpan — tags each span with whether this is a synthetic/bot request (useful for filtering out monitoring traffic in your trace dashboard)

Data Flow Summary

```
User Action
    → fetch() call auto-instrumented
    → Span created with session ID + synthetic flag
    → Trace headers injected into request (W3C format)
    → Span batched & sent every 500ms → OTLP Collector
    → Backend receives traceparent header → continues the same trace
```

The async/dynamic import of ZoneContextManager at the top is a common Next.js pattern to ensure this only runs client-side, since Zone.js and browser APIs don't exist in Node.js (SSR).

## Question: Do the libraries auto-generate the span/traces?

Yes, mostly! Here's what's automatic vs. manual:
Automatic (from getWebAutoInstrumentations)
The auto-instrumentation handles the heavy lifting:

- fetch / XMLHttpRequest — every network call gets a span automatically, including URL, method, status code, and timing
- Page load — initial page load, resource timing, and navigation are traced
- User interactions — clicks and other events (depending on config)

So for something like this:

```javascript
fetch("/api/users"); // ← span automatically created, trace header injected
```

You'd get a span with no extra code on your part.

**Manual (you write it yourself)**

For custom business logic, you'd instrument it yourself:

```javascript
const tracer = trace.getTracer("my-app");

const span = tracer.startSpan("process-checkout");
// ... your logic
span.end();
```

Or more idiomatically with a wrapper:

```javascript
tracer.startActiveSpan("process-checkout", (span) => {
  // your logic
  span.end();
});
```

**The middle ground — custom attributes on auto spans**
That's exactly what this line in the snippet does:

```javascript
applyCustomAttributesOnSpan(span) {
  span.setAttribute('app.synthetic_request', IS_SYNTHETIC_REQUEST);
}
```

The span itself is auto-created, but you're hooking in to add extra metadata to it.

In short
ThingAuto?fetch / XHR spans✅ YesPage load / navigation✅ YesTrace header propagation✅ YesBusiness logic spans❌ ManualCustom attributes❌ ManualSession ID tagging (SessionIdProcessor)⚙️ Custom processor, runs automatically once written

So for a typical Next.js app, most of your network and performance tracing is zero-config, but you'd manually instrument things like form submissions, cart logic, or any domain-specific flows you care about.

## Question: how does the traceId get propagated to backend/downstream services

**The Propagation Mechanism**
When fetch is called, the auto-instrumentation injects trace headers into the HTTP request before it goes out. This is configured here in the snippet:

```javascript
'@opentelemetry/instrumentation-fetch': {
  propagateTraceHeaderCorsUrls: /.*/,  // ← enables header injection on ALL requests
}
```

**What Gets Injected**
The two propagators define the header format:

```javascript
propagators: [
  new W3CBaggagePropagator(), // → injects "baggage" header
  new W3CTraceContextPropagator(), // → injects "traceparent" header
];
```

A real outgoing request would carry headers like:

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             │  │                                │                │
             │  └─ traceId (128-bit)             └─ spanId        └─ flags
             └─ version

baggage: sessionId=abc123, userId=xyz
```

The traceId is the key — it stays the same across every service in the chain.

**What Happens on the Backend**
The backend must have OTel set up to extract these headers and continue the trace:

```javascript
// Node.js/Express backend example
import { W3CTraceContextPropagator } from "@opentelemetry/core";

// OTel SDK does this automatically if configured:
// 1. Reads "traceparent" from incoming request headers
// 2. Extracts the traceId + parent spanId
// 3. Creates a new span as a *child* of the frontend span
```

So the backend span becomes a child of the frontend span, forming a tree:

```
Trace ID: 4bf92f3577b34da6a3ce929d0e0e4736
│
├── [Browser] fetch /api/checkout          (spanId: aaa)
│       └── [Node API] POST /api/checkout  (spanId: bbb, parentSpanId: aaa)
│               └── [DB] INSERT orders     (spanId: ccc, parentSpanId: bbb)
```

**CORS Gotcha**
Since frontends typically call different origins, the headers need to be allowed by CORS. The backend must explicitly permit them:

```javascript
// Express example
app.use(
  cors({
    allowedHeaders: ["traceparent", "tracestate", "baggage"],
  }),
);
```

That's why propagateTraceHeaderCorsUrls: /.\*/ exists — it tells the instrumentation to inject trace headers even on cross-origin requests. Without it, OTel would skip header injection for CORS requests by default.

**End-to-End Summary**

```
Browser fetch()
  → OTel intercepts
  → Generates/continues traceId
  → Injects traceparent + baggage headers
  → HTTP request sent
      → Backend extracts traceparent
      → Creates child span with same traceId
      → Propagates further to DB, queues, etc.
          → All spans collected → sent to same OTel Collector
              → Visualized as a single trace in Jaeger/Grafana/Datadog etc.
```

The magic is that the traceId never changes — only new child spanIds are created at each hop, which is what allows tools like Jaeger to reconstruct the full request journey across services.

## Question: Is there a way to instrument axios requests

Yes! There are two approaches:
**Option 1: Auto-Instrumentation (Recommended)**
Replace or supplement your getWebAutoInstrumentations config — it supports an XMLHttpRequest instrumentation that covers Axios (since Axios uses XHR under the hood in browsers):

```javascript
getWebAutoInstrumentations({
  "@opentelemetry/instrumentation-fetch": {
    propagateTraceHeaderCorsUrls: /.*/,
    clearTimingResources: true,
  },
  "@opentelemetry/instrumentation-xml-http-request": {
    propagateTraceHeaderCorsUrls: /.*/, // ← catches Axios requests
  },
});
```

This requires no changes to your Axios code — every request is traced automatically.

**Option 2: Axios Interceptor (Manual, more control)**

If you want custom attributes or business logic on Axios spans, you can wire it up via interceptors:

```javascript
import axios from "axios";
import { trace, context, propagation } from "@opentelemetry/api";

const tracer = trace.getTracer("axios-tracer");

axios.interceptors.request.use((config) => {
  const span = tracer.startSpan(
    `HTTP ${config.method?.toUpperCase()} ${config.url}`,
  );

  // Inject trace headers into Axios request
  const carrier = {};
  propagation.inject(context.active(), carrier);
  config.headers = { ...config.headers, ...carrier };

  // Attach span to config so we can end it in response interceptor
  config.metadata = { span };
  return config;
});

axios.interceptors.response.use(
  (response) => {
    const span = response.config.metadata?.span;
    span?.setAttribute("http.status_code", response.status);
    span?.end();
    return response;
  },
  (error) => {
    const span = error.config?.metadata?.span;
    span?.recordException(error);
    span?.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    span?.end();
    throw error;
  },
);
```

**Option 3: Axios-OpenTelemetry Plugin**

There's also a community package that wraps this up for you:

```
npm install axios-otel-interceptor
```

```javascript
import { addAxiosInterceptors } from "axios-otel-interceptor";
addAxiosInterceptors(axios);
```

Which to Use?
ApproachEffortControlBest Forinstrumentation-xml-http-requestZeroLowMost casesAxios interceptorMediumHighCustom attributes, filteringCommunity pluginLowMediumQuick setup with more control than auto

Option 1 is usually enough since Axios uses XHR in browsers. The main reason to go manual is if you need to tag spans with app-specific data like userId, orderId, etc. on a per-request basis.

## Question: I work in a microservices architecture environment (still in it's infancy). I want o have a unique ID be generated that I can use to query all logs for request as it travels through the various services. E.g. request starting at the frontend web app makes it way through several backend services and then back to the front end. What does OTEL give me over just creating a uuid in the frontend and propagating through the various microservices via a header.

**What a DIY UUID Gives You**

It's actually a solid starting point and solves the correlation problem:
requestId: uuid-1234
→ Service A logs: "requestId: uuid-1234, processed order"
→ Service B logs: "requestId: uuid-1234, charged payment"
→ Query all logs by uuid-1234 ✅

If you're early-stage, this is perfectly reasonable and many teams do exactly this.

**What OTel Adds On Top**

1. Causality, not just correlation

A UUID tells you which requests are related. OTel tells you how they're related:

```
uuid-1234 → who called who? in what order? ❌
traceId-1234 →
  Frontend (200ms)
    └── Auth Service (12ms)
    └── Order Service (180ms)
          └── Inventory Service (90ms)  ← this was the bottleneck
          └── DB query (85ms)
```

You get a causal tree, not just a flat list of correlated logs.

2. Timing & performance out of the box

OTel spans automatically capture:

- How long each service took
- How long the entire request took end-to-end
- Where time was actually spent

With a UUID you'd have to manually timestamp every hop and do the math yourself.

3. Automatic instrumentation

With UUID you have to manually pass and log it everywhere. OTel auto-instruments fetch, XHR, DB clients, HTTP servers etc. — the context propagates without you touching every callsite.

4. Standardized, tool-compatible

OTel traces plug directly into Jaeger, Grafana Tempo, Datadog, Honeycomb, New Relic etc. out of the box. You get a UI like this for free:

```
Trace View:
[==============================================================] 200ms  Frontend
  [====] 12ms  Auth Service
  [==============================================] 180ms  Order Service
    [====================] 90ms  Inventory Service
    [===================] 85ms  Postgres query
```

With a UUID approach you'd have to build that querying/visualization yourself.

5. Spans carry structured metadata

Each hop can attach typed attributes, not just log strings:

```javascript
span.setAttribute("order.id", orderId);
span.setAttribute("user.tier", "premium");
span.setAttribute("http.status_code", 200);
span.recordException(error); // captures stack trace, links to the span
```

Honest Take for an Early-Stage Team

| Feature                             | DIY UUID + OTel Log Correlation | (Alternative Approach) |
| ----------------------------------- | ------------------------------- | ---------------------- |
| Honest Take for an Early-Stage Team |                                 |                        |
| Request causality                   | ❌                              | ✅                     |
| Timing / bottleneck detection       | ❌ Manual                       | ✅ Auto                |
| Auto-instrumentation                | ❌                              | ✅                     |
| Works with observability tools      | ❌                              | ✅                     |
| Setup complexity                    | Low                             | Medium                 |

The pragmatic path for an early-stage system:

Now — OTel actually isn't that hard to start with. The traceId is your UUID, so you get correlation for free, and you can start querying logs by it immediately
As you scale — you get timing, causality, and tooling without having to retrofit a custom correlation system later

The main downside of starting with a DIY UUID is that once you want the richer data, you'll need to rip it out and replace it anyway. OTel's traceId gives you the UUID behavior as a subset of what it does.

## Question: Can you give me an otel setup for a frontend react application built with vite running on nginx and a backend node.js + express application

Frontend (React + Vite)
Install dependencies:

```javascript
npm install @opentelemetry/api \
  @opentelemetry/sdk-trace-web \
  @opentelemetry/sdk-trace-base \
  @opentelemetry/auto-instrumentations-web \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/resources \
  @opentelemetry/semantic-conventions \
  @opentelemetry/context-zone \
  @opentelemetry/core
```

`src/instrumentation.js`

```javascript
import { ZoneContextManager } from "@opentelemetry/context-zone";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { WebTracerProvider } from "@opentelemetry/sdk-trace-web";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { getWebAutoInstrumentations } from "@opentelemetry/auto-instrumentations-web";
import { registerInstrumentations } from "@opentelemetry/instrumentation";

export function initTracing() {
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: import.meta.env.VITE_OTEL_SERVICE_NAME || "frontend",
  });

  const provider = new WebTracerProvider({
    resource,
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({
          url:
            import.meta.env.VITE_OTEL_EXPORTER_URL ||
            "http://localhost:4318/v1/traces",
        }),
        { scheduledDelayMillis: 500 },
      ),
    ],
  });

  provider.register({
    contextManager: new ZoneContextManager(),
    propagator: new CompositePropagator({
      propagators: [
        new W3CBaggagePropagator(),
        new W3CTraceContextPropagator(),
      ],
    }),
  });

  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      getWebAutoInstrumentations({
        "@opentelemetry/instrumentation-fetch": {
          propagateTraceHeaderCorsUrls: /.*/,
          clearTimingResources: true,
        },
        "@opentelemetry/instrumentation-xml-http-request": {
          propagateTraceHeaderCorsUrls: /.*/,
        },
      }),
    ],
  });
}
```

`src/main.tsx` — init before anything else:

```javascript
import { initTracing } from './instrumentation';
initTracing(); // must be first

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
```

`.env`

```
VITE_OTEL_SERVICE_NAME=my-app-frontend
VITE_OTEL_EXPORTER_URL=http://localhost:4318/v1/traces
```

**Nginx Config**

You need to allow the OTel headers through CORS, and optionally proxy the collector:

`nginx.conf`

```
server {
    listen 80;
    server_name localhost;
    root /usr/share/nginx/html;
    index index.html;

    # Serve React app
    location / {
        try_files $uri $uri/ /index.html;
    }

    # Optional: proxy OTEL collector so you don't expose it directly
    # Frontend sends to /otel, nginx forwards to collector
    location /otel/ {
        proxy_pass http://otel-collector:4318/;
        proxy_http_version 1.1;

        # CORS headers for OTel
        add_header 'Access-Control-Allow-Origin' '$http_origin' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'traceparent, tracestate, baggage, content-type' always;

        if ($request_method = OPTIONS) {
            return 204;
        }
    }
}
```

If you use the nginx proxy approach, update your env:

```
VITE_OTEL_EXPORTER_URL=http://localhost/otel/v1/traces
```

**Backend (Node.js + Express)**

Install dependencies:

```
npm install @opentelemetry/api \
  @opentelemetry/sdk-node \
  @opentelemetry/auto-instrumentations-node \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/resources \
  @opentelemetry/semantic-conventions
```

`src/instrumentation.ts` — this must be loaded before Express:

```javascript
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || "backend",
  }),
  spanProcessors: [
    new BatchSpanProcessor(
      new OTLPTraceExporter({
        url: process.env.OTEL_EXPORTER_URL || "http://localhost:4318/v1/traces",
      }),
    ),
  ],
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-http": { enabled: true },
      "@opentelemetry/instrumentation-express": { enabled: true },
      "@opentelemetry/instrumentation-pg": { enabled: true }, // if using postgres
      "@opentelemetry/instrumentation-mongoose": { enabled: true }, // if using mongo
    }),
  ],
});

sdk.start();

// Graceful shutdown
process.on("SIGTERM", () => sdk.shutdown());
process.on("SIGINT", () => sdk.shutdown());
```

`src/server.ts`

```javascript
import "./instrumentation"; // must be first import

import express from "express";
import cors from "cors";

const app = express();

// Allow OTel headers from frontend
app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    allowedHeaders: [
      "content-type",
      "traceparent", // W3C trace context
      "tracestate",
      "baggage", // W3C baggage
    ],
  }),
);

app.use(express.json());

// Optional: middleware to expose traceId on every request for logging
import { trace } from "@opentelemetry/api";

app.use((req, res, next) => {
  const span = trace.getActiveSpan();
  if (span) {
    const { traceId } = span.spanContext();
    res.setHeader("X-Trace-Id", traceId); // send traceId back to frontend
    req.traceId = traceId; // attach to request for logging
  }
  next();
});

app.get("/api/hello", (req, res) => {
  res.json({ message: "hello", traceId: req.traceId });
});

app.listen(3001, () => console.log("Server running on port 3001"));
```

`.env`

```
OTEL_SERVICE_NAME=my-app-backend
OTEL_EXPORTER_URL=http://localhost:4318/v1/traces
FRONTEND_URL=http://localhost:3000
```

**Run with:**

```bash
# node needs --require to load instrumentation before anything else
node --require ./dist/instrumentation.js dist/server.js

# or with ts-node
ts-node --require ./src/instrumentation.ts src/server.ts
```

**OTel Collector (Docker Compose)**
You'll need a collector to receive and forward spans:

`otel-collector-config.yaml`

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
      grpc:
        endpoint: 0.0.0.0:4317

processors:
  batch:
    timeout: 1s

exporters:
  # Send to Jaeger for visualization
  otlp/jaeger:
    endpoint: jaeger:4317
    tls:
      insecure: true
  # Also log to console for debugging
  debug:
    verbosity: detailed

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/jaeger, debug]
```

`docker-compose.yaml`

```yaml
services:
  otel-collector:
    image: otel/opentelemetry-collector-contrib:latest
    volumes:
      - ./otel-collector-config.yaml:/etc/otel-collector-config.yaml
    command: ["--config=/etc/otel-collector-config.yaml"]
    ports:
      - "4317:4317" # gRPC
      - "4318:4318" # HTTP

  jaeger:
    image: jaegertracing/all-in-one:latest
    ports:
      - "16686:16686" # Jaeger UI → http://localhost:16686
      - "4317" # accepts traces from collector
```

**How it all fits together**

```
React App (Vite)
  → fetch('/api/hello')
  → OTel injects: traceparent: 00-<traceId>-<spanId>-01
      ↓
Nginx
  → proxies to Express (passes headers through)
      ↓
Express + Node
  → OTel extracts traceparent
  → Creates child span with same traceId
  → Logs, DB calls etc. all tagged to same trace
      ↓
Both services → OTel Collector → Jaeger
  → Query by traceId → see full request journey
```

Once it's running, hit http://localhost:16686 in Jaeger and you'll see the full trace from browser click all the way through your Express handlers.
