# Speed / MonitorMyHost - System Architecture & End-to-End Documentation


### 1.3 Directory & Module Structure

```
Backend/
├── prisma/
│   ├── schema.prisma              # PostgreSQL models, enums, indexes
│   └── migrations/                # Database migrations & SQL retention procedures
└── src/
    ├── index.js                   # HTTP server & Socket.IO initialization
    ├── server.js                  # Express app, middleware, routes, CORS
    ├── config/
    │   ├── db.prismaSQL.js        # Prisma client & connection logic
    │   └── redis.js               # Deprecated/no-op Redis stub
    ├── Controllers/               # Business logic & request handling
    │   ├── Auth.Controller.js     # Google OAuth & session management
    │   ├── User.Controller.js     # Registration, login, OTP reset, session limits
    │   ├── Admin.Controller.js    # SuperAdmin & Admin runner management
    │   ├── uptimeRobot.Controller.js # Uptime monitor CRUD & ASN info
    │   ├── HostingReview.Controller.js # CMS reviews & aggregated stats
    │   └── ... (ttfb, lighthouse, dns, redirect, whois controllers)
    ├── Middleware/
    │   ├── authentication.Mw.js   # Session verification & role hierarchy
    │   ├── guestDemo.Mw.js        # Guest session setup & room resolution
    │   ├── guestDemoUsage.Mw.js   # Guest quota tracking & daily limits
    │   └── Socket.middleware.js   # Socket.IO handshake auth & room join
    ├── queue/
    │   ├── boss.js                # pg-boss instance, retry & retention config
    │   ├── *.queue.js             # Queue name constants & enqueuers
    │   └── *.QeventListner.js     # EventEmitter wrappers around boss.onComplete
    ├── Services/
    │   ├── jobIdResolver.Service.js # UUID-to-DB ID resolution & in-memory cache
    │   ├── uptimeScheduler.Service.js # 1-min cron dispatcher (FOR UPDATE SKIP LOCKED)
    │   ├── uptimeChecker.Service.js   # HTTP probe & SSL cert inspection
    │   ├── SenddOtp.Service.js    # SMTP email delivery (OTPs & alerts)
    │   ├── psInsight.Service.js   # Google PageSpeed API integration
    │   ├── WhoisLookup.Service.js # RDAP client
    │   ├── redirectCheck.Service.js # Hop-by-hop redirect follower
    │   └── runners/               # Uptime runner strategies (local, lambda, http)
    ├── socket/                    # Socket.IO event emitters & catchup logic
    │   ├── catchup.Service.js     # Reconnect fallback & missed result catchup
    │   └── */*.queueresult.js     # Queue completion listeners -> socket emits
    ├── Validators/
    │   ├── RateLimiting.js        # IP rate limiters & slow-down rules
    │   └── ZodSchema.js           # Request schemas & DOMPurify sanitization
    └── Workers/                   # Background job consumers (pg-boss.work)
        ├── worker.js              # Master worker launcher & graceful shutdown
        ├── uptime.Worker.js       # Batch monitor processor & alert engine
        └── ... (ttfb, lighthouse, dns, redirect, whois workers)
```

---





###  Server Initialization & Handshake Authentication
Attached to the HTTP server in `src/index.js`.
* **Handshake Authentication (`Middleware/Socket.middleware.js`):**
  1. Inspects cookies from handshake headers.
  2. Extracts and verifies signed `sid` cookie via `cookieParser.signedCookie`.
  3. Verifies session in PostgreSQL (`prisma.session.findFirst`).
  4. If authenticated: joins room `"user:<userId>"`.
  5. If unauthenticated: validates `x-guest-id` and joins room `"guest:<guestId>"`.

###  Worker-to-Socket Event Bridge
Workers return job results to `pg-boss`. A bridge pattern distributes completed jobs to socket rooms:

```
[Worker] completes job
       │
       ▼
[pg-boss] writes completion record to PostgreSQL
       │
       ▼
[TtfbQueueEvents / UptimeQueueEvents] (QeventListner.js)
  └── Listens to boss.onComplete()
  └── Emits 'completed' event
       │
       ▼
[setupTtfbQueueResult / UptimeRobotEventHandler] (queueresult.js)
  └── Extracts target roomId ("user:123" or "guest:abc")
  └── io.to(roomId).emit("service:result", payload)
       │
       ▼
[Client Socket] Receives event and updates React state
```


## 7. End-to-End Sequence Diagrams

### 7.1 Flow A: User Authentication & Registration

```mermaid
sequenceDiagram
    autonumber
    actor User as Client Browser
    participant API as User.Controller.js
    participant Zod as ZodSchema.js
    participant Mail as SenddOtp.Service.js
    participant DB as PostgreSQL (Prisma)

    Note over User, DB: 1. Registration & OTP Verification
    User->>API: POST /user/send-otp { email }
    API->>Zod: Validate email format
    API->>DB: Upsert OTP (10 min expiry, attempts: 0)
    API->>Mail: sendMail (Nodemailer SMTP)
    Mail-->>User: Delivers 4-digit OTP to inbox
    API-->>User: 200 OK "OTP sent"

    User->>API: POST /user/register { name, email, password, otp }
    API->>Zod: Sanitize name (DOMPurify), validate password & email
    API->>DB: Verify OTP & attempts (< 5)
    API->>DB: Delete OTP row
    API->>DB: Create User (bcrypt hashed password)
    API->>DB: Create Session UUID (7 days)
    API-->>User: Set-Cookie: sid=UUID (HttpOnly, Secure, Lax)

    Note over User, DB: 2. Subsequent Authenticated Request
    User->>API: GET /user/home (Cookie: sid=UUID)
    API->>DB: Check Session where id=UUID AND expiresAt > NOW()
    DB-->>API: Returns User (omits password)
    API-->>User: 200 OK { user }
```

---

### 7.2 Flow B: Asynchronous Diagnostic Job Flow (TTFB Probe)

```mermaid
sequenceDiagram
    autonumber
    actor Client as React Client (useTTFB)
    participant SIO as Socket.IO Server
    participant API as ttfb.Controller.js
    participant Boss as pg-boss Queue
    participant Worker as ttfb.Worker.js
    participant Probe as Target / Lambda
    participant DB as PostgreSQL (Prisma)
    participant Listener as ttfb.queueresult.js

    Client->>SIO: Connect (Handshake auth: assigns room 'user:42')
    Client->>API: POST /ttfb/find { url: "example.com", region: "india" }
    API->>DB: INSERT INTO "Ttfb" (status: 'queued', roomId: 'user:42')
    DB-->>API: Returns ttfbDb.id = 101
    API->>Boss: boss.send("ttfb-india", { ttfbdbId: "101", roomId: "user:42" })
    Boss-->>API: Returns pg-boss job UUID ("job-789")
    API-->>Client: 202 Accepted { jobId: "job-789", ttfbdbId: "101" }

    Boss->>Worker: boss.work() picks up job
    Worker->>Probe: measureTTFB(targetUrl) (DNS, TCP, TLS, TTFB timings)
    Probe-->>Worker: Latency metrics returned
    Worker->>DB: UPDATE "Ttfb" SET status='completed', result={...} WHERE id=101
    Worker-->>Boss: Worker completes (returns payload)

    Boss->>Listener: boss.onComplete("ttfb-india") triggers
    Listener->>SIO: io.to("user:42").emit("ttfb:result", payload)
    SIO-->>Client: WebSocket pushes 'ttfb:result'
    Client->>Client: Updates UI state (renders latency cards & charts)
```

---

### 7.3 Flow C: Scheduled Uptime Monitoring Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant Cron as pg-boss Cron (* * * * *)
    participant Dispatcher as uptimeScheduler.Service.js
    participant DB as PostgreSQL (Prisma)
    participant Boss as pg-boss (uptime-batch)
    participant Worker as uptime.Worker.js
    participant Runner as Runner Engine (Local/Lambda)
    participant SMTP as Nodemailer SMTP
    participant SIO as Socket.IO (user rooms)

    Cron->>Dispatcher: 1-minute tick fires
    Dispatcher->>DB: UPDATE "UptimeMonitor" SET nextCheckAt = NOW() + 150s<br/>WHERE nextCheckAt <= NOW() FOR UPDATE SKIP LOCKED
    DB-->>Dispatcher: Returns acquired monitors
    Dispatcher->>Dispatcher: Chunks monitors into batches of 50
    Dispatcher->>Boss: boss.send("uptime-batch", { monitorIds: [...] })

    Boss->>Worker: boss.work("uptime-batch") handles chunk
    Worker->>Runner: runBatch(monitors) in parallel
    Runner-->>Worker: HTTP status codes & response times
    
    alt Site Down (500, 502, 503, 404, or Timeout)
        Worker->>Worker: Check alert cooldown (30 min throttle)
        Worker->>SMTP: sendSiteDownEmail(site owner)
    end

    Worker->>DB: $transaction([<br/>  prisma.uptimeResult.createMany(...),<br/>  prisma.uptimeMonitor.updateMany(nextCheckAt = NOW() + interval)<br/>])
    Worker-->>Boss: Returns batch results

    Boss->>SIO: boss.onComplete emits per-monitor result
    SIO-->>SIO: Broadcasts 'uptime:result' to individual "user:<id>" rooms
```

---

