# 📞 Call Desk: customer call-backs without the chaos

Call Desk is an internal web app for a hardware support team. It replaces **WhatsApp-group call-backs**, where sales, BD and
trainers posted a customer's number in a group and hoped someone would call back.

In Call Desk:
- a request is raised in seconds
- it **rings on exactly one free caller's screen**
- it is tracked live until it is closed
- every step is written to the team's Google Sheet automatically

> **Note:** this public copy is for review. Project IDs, keys, URLs, sheet names and people's names are masked as `****`.
> No customer or employee data is in this repository.

| | |
|---|---|
| **App** | v6.50 (`web/`) |
| **Backend bridge** | v7.13 (`apps-script/`) |
| **Call connector** | v1.8.0 (`extension/`) |
| **Users** | Company staff only, company Google sign-in |
| **Owner** | `****` (Hardware Team) |

---

## 🎯 Use case

**Who:** the Hardware support team, plus the colleagues who raise calls to it (Sales, BD, trainers): about 90 company staff.
**What for:** customer call-backs. A customer needs a call from the Hardware team, for example about device setup, an issue or a replacement.
**Where it is used:** inside the company only. Company Google sign-in is required, and nothing is exposed to customers.

| Step | Who | What happens in Call Desk |
|---|---|---|
| 1 | Sales / BD / trainer | Raises a call: customer number, organisation, issue, priority |
| 2 | System | Gives it a call number and rings **one** free Hardware caller |
| 3 | Caller | Calls the customer, then closes with Done / Reschedule / Not answering and a remark |
| 4 | Raiser | Sees the live status and the final remark, with no need to ask |
| 5 | Manager | Watches the queue, caller status and late calls, and steps in if needed |
| 6 | Bridge | Writes the whole call to the team's Google Sheet automatically |

**Data it handles:** the customer's phone number, the restaurant / organisation name, the issue and call notes, plus staff names and call stats.
It holds no payment data and no passwords.

## ✅ Live and in daily use

Call Desk is **live in production** and is used every day by the Hardware team and the staff who raise calls to it.
It has fully replaced the WhatsApp-group process for Hardware call-backs.

| | |
|---|---|
| **Status** | Live, in daily use |
| **Users** | ~90 staff (raisers, callers, managers, admin) |
| **A typical day** | 60+ calls raised and handled (e.g. 63 raised, 56 closed in one day) |
| **Sheet** | Every call is synced automatically. No manual entry since go-live |
| **Running cost** | ₹0 (free tier), with automatic Sheet-mode fallback |

---

## 1. The problem it solves

| In a WhatsApp group… | In Call Desk |
|---|---|
| A number scrolls away under 200 other messages | Every request becomes a numbered call (`GC-yyMMdd-nnn`) with a status |
| Two people call the same customer, or nobody does | The call is **locked to one caller** at a time and rings only on their screen |
| Nobody knows how long a customer has waited | A timer runs per priority (SLA). Managers are alerted when a call is late |
| "Any update??" messages all day | The raiser sees the live status and the closing remark on their own screen |
| Someone copies everything into the sheet at night | The sheet fills itself, row by row, within a minute |
| The same customer is raised again and again | Duplicate check warns before a second open call for the same number |

---

## 2. How it works

### 2.1 A call's journey

```mermaid
sequenceDiagram
    autonumber
    actor R as Raiser (Sales / BD / Trainer)
    participant A as Call Desk app
    participant D as Live database
    actor C as Free caller
    participant S as Google Sheet

    R->>A: Raise call (number, organisation, issue, priority)
    A->>D: Check for an open call with this number, then save GC-yyMMdd-nnn
    D-->>C: Rings on ONE free caller's screen (sound + notification)
    alt Caller takes it
        C->>D: Start call → talk → Done / Reschedule / Not answering
    else Not taken in time
        D-->>D: Passes to the next free caller (each caller once)
        Note over D: Missed by everyone → stops ringing,<br/>waits in the queue for "Pick" or a manager
    end
    D-->>R: Live status, attempts and closing remark
    D->>S: Bridge copies every change into the sheet (≤ 1 min)
```

### 2.2 The pieces

```mermaid
flowchart LR
    subgraph People["People's browsers (web/)"]
        R[Raise a call]
        Q[Caller: queue + ringing]
        B[Manager: live board + reports]
    end
    subgraph Cloud["Google / Firebase (****)"]
        AUTH[Google sign-in<br/>company accounts only]
        DB[(Firestore<br/>live database)]
        RULES{{Security rules<br/>who may change what}}
    end
    subgraph Bridge["Apps Script bridge (apps-script/)"]
        SYNC[Sheet sync<br/>every minute]
        TIMERS[Timers: stuck calls,<br/>follow-ups, SLA alerts]
        PUSH[Push notifications]
        BK[Sheet-mode backup API]
    end
    SHEET[(Google Sheet<br/>master record)]

    R & Q & B -- sign in --> AUTH
    R & Q & B <-- live updates --> DB
    DB --- RULES
    DB --> SYNC --> SHEET
    TIMERS --> DB
    PUSH --> Q & B
    BK <--> SHEET
```

### 2.3 Status of a call

```mermaid
stateDiagram-v2
    [*] --> NEW: raised
    NEW --> ASSIGNED: rings on a free caller
    ASSIGNED --> NEW: not taken in time → next caller
    ASSIGNED --> IN_CALL: Start call
    IN_CALL --> DONE: closed with concern + remark
    IN_CALL --> CALLBACK: rescheduled / customer busy
    IN_CALL --> UNREACHABLE: not answering (tries used up)
    CALLBACK --> ASSIGNED: due time reached
    UNREACHABLE --> NEW: reopened
    DONE --> [*]
```

---

## 3. How it removes human error

| Human error (before) | What the system does now |
|---|---|
| Two callers dial the same customer | Taking a call is an **atomic database transaction**. Only one caller can hold it. A second tap gets "already taken". |
| A number posted twice gets two separate call-backs | An `openPhones/{number}` lock is checked in the same transaction. A second request for an open number is linked to the first, not duplicated. |
| A call is forgotten because the caller went on break | Calls ring only for callers marked **Available**. A ring not taken in time passes on. A caller who misses repeatedly is set Away automatically. |
| A call sits with someone who left for the day | Managers can take back or reassign any held call. Timers release calls that rang without being started. |
| Wrong or inconsistent status text in the sheet | Status, concern and quick remarks are **picked from fixed lists**, never typed. The sheet's own dropdown values are used exactly. |
| Typos while copying into the sheet | Nobody copies. The bridge writes the row (number, organisation, caller, attempts, talk time, status, remark) by itself. |
| Customer waits too long, nobody notices | Each priority has an SLA. A chip goes green → amber → red, and Admin / Main manager get an alert when a call is late. |
| "Did anyone call them back?" | The raiser sees every attempt, the reschedule time and the final remark live. They can ask for an update with one tap. |
| Wrong number format (spaces, +91, 0) | Numbers are cleaned and checked to 10 digits before saving. |
| Calls raised at night get lost | After office hours the app pauses live data, but raising still works. The call waits for the morning queue. |

---

## 4. Features

**Raiser (Sales / BD / Trainer)**
- Raise a call with priority and optional preferred time
- My requests, with live status
- Call again, ask for an update, notifications

**Caller**
- Available / Away
- Auto-assigned ringing with sound and notification
- Start call, Done, Reschedule, Not answering, Release, Skip & break
- One-tap dial through the connector, with talk time and answered status saved
- My history
- "Calls waiting" reminder

**Manager / Main manager / Admin**
- Live board: queue, caller status, calls on hold, closed today
- Assign or take back calls; set callers Available or Away
- History with filters, Reports (SLA met %, talk time, per caller, per team), CSV export
- Team alerts for Admin and Main manager

**Admin**
- Users: roles, teams, who gets alerts
- Settings: office hours, SLA, remarks, sounds
- Audit log of every change

**Built in**
- Light and dark themes
- Keyboard shortcuts, first-time tour per role
- Installable app (PWA)
- Night mode
- Automatic Sheet mode if the database is unavailable

---

## 5. Technical overview

| Layer | Technology | Notes |
|---|---|---|
| Front end | Single `index.html`, plain JavaScript + CSS, no framework or build step | Loads fast. Service worker for updates and offline shell |
| Hosting | Netlify (static, HTTPS, CDN) | `web/` folder. Strict security headers in `web/_headers` |
| Auth | Firebase Authentication, Google sign-in | Only verified company-domain accounts |
| Live data | Cloud Firestore with realtime listeners | Each screen subscribes only to what its role needs |
| Access control | Firestore Security Rules (`firebase/firestore.rules`) | Roles enforced server-side: user, caller, manager, main manager, admin |
| Background jobs | Google Apps Script (`apps-script/Code.gs`), 1-minute trigger | Sheet sync, timers, web push (FCM v1), backup API |
| Records | Google Sheets | The team's existing sheet stays the master record |
| Dialer | Chrome extension, Manifest V3 (`extension/`) | Dials through the telephony portal, returns talk time / answered / recording |

**Data model (Firestore collections)**

| Collection | What it holds |
|---|---|
| `tickets` | One document per call: status, owner, attempts, history, remarks |
| `users` | Role, teams, availability, rights |
| `openPhones` | Lock so one number has only one open call |
| `counters` | Daily call numbers |
| `meta` | Settings, dropdown lists, names |
| `presence` / `online` | Who is online, for the board and reports |
| `audit` | Every admin change |
| `dirty` | Marks calls that still need copying to the sheet |

**Built to run on the free tier (no running cost)**
- The sheet-sync marker lives in `dirty/`, which no screen listens to, so syncing wakes no open screen.
- A call that rang for every free caller stops ringing instead of looping.
- History / Reports / Live keep a 2-hour browser cache and fetch only "what changed since" (`updatedAt` / `lastSeen`).
- The bridge re-reads the people list only when it changed.
- Night mode stops live listeners outside office hours.
- If the daily quota is still reached, the app switches to **Sheet mode**: raise, take and close keep working through the Google Sheet until the quota resets.

---

## 6. 🔒 Security checklist

| # | Check | Status |
|---|---|---|
| 1 | HTTPS everywhere (auto-renewed certificate) | ✅ |
| 2 | Login on every page; only verified company Google accounts | ✅ |
| 3 | Roles enforced **server-side** by Firestore rules, not only in the UI | ✅ |
| 4 | Callers change only calls they hold; raisers only their own requests; only admins manage users and settings | ✅ |
| 5 | No passwords stored (Google sign-in only) | ✅ |
| 6 | No secrets in the repository. The Firebase web config is public by design; access is controlled by sign-in and rules | ✅ |
| 7 | No customer or employee data in the repository | ✅ |
| 8 | Security headers: CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy | ✅ |
| 9 | No servers or open ports of our own (static hosting + managed Google services) | ✅ |
| 10 | Audit log of user and settings changes | ✅ |
| 11 | Backup (Sheet mode) requests verified against the sender's Google sign-in token | ✅ |
| 12 | Old calls cleaned from the database after the retention period (the sheet keeps the record) | ✅ |
| 13 | Restrict the web API key to the required Google APIs | ⏳ planned |
| 14 | Independent security test (VAPT) | ⏳ requested |

## 7. Data handled (not stored in this repo)

| Data | Where it lives |
|---|---|
| Customer phone number, restaurant / organisation name, issue, remarks | Firestore + Google Sheet |
| Staff name, email, role, team, call stats | Firestore |
| Payment data, passwords | **Not collected** |

---

## 8. Future plan

- **One entry point for every Hardware call.** All incoming Hardware calls are raised and tracked here, and the raiser always sees whether a call-back is needed.
- **Customer view in the Payroll dashboard.** A restaurant sees that its call was received and when it will be handled.
- **QA / Replacement tickets from a call.** A ticket raised from a call automatically CCs the person who raised the call, and the ticket number is saved on the call. (The ticket-number link already works with the QA desk.)
- **Company infrastructure.** Move the database to company-managed hosting (AWS or the company Google Cloud billing account) so there is no free-tier limit.

## 9. Repository layout

```
web/            the app (deploy this folder)
apps-script/    Code.gs bridge + appsscript.json
firebase/       firestore.rules + firestore.indexes.json
extension/      Chrome call-connector extension
```
