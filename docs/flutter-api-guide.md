# VDTI Service Hub — API Guide for the Flutter App

This guide covers everything the mobile app needs for **clients & plants, AMC contracts, the AMC calendar, visits (jobs), pump service records and Excel downloads**.

- **Base URL:** `https://api.vdtil.com/api`
- **Format:** JSON in, JSON out (except the Excel downloads, which return a file)
- **Swagger (full reference):** served by the backend, see `src/config/swagger.js`

---

## Contents

1. [Authentication](#1-authentication)
2. [Conventions (errors, dates, roles)](#2-conventions)
3. [How the data fits together](#3-how-the-data-fits-together)
4. [Plants](#4-plants)
5. [AMC contracts](#5-amc-contracts)
6. [AMC calendar](#6-amc-calendar)
7. [Visits (jobs)](#7-visits-jobs)
8. [Pumps serviced on a visit](#8-pumps-serviced-on-a-visit)
9. [Technician app: my visits & dashboard](#9-technician-app-my-visits--dashboard)
10. [Excel downloads](#10-excel-downloads)
11. [Common app flows, step by step](#11-common-app-flows-step-by-step)
12. [Dart models](#12-dart-models)
13. [Enums and fixed values](#13-enums-and-fixed-values)

---

## 1. Authentication

### Login

```
POST /api/auth/login
```

```json
{ "email": "ravi@vdtil.com", "password": "secret" }
```

You can send `phone_number` instead of `email`.

**200**

```json
{
  "success": true,
  "message": "Welcome back, Ravi!",
  "token": "eyJhbGciOi...",
  "user": {
    "id": 12, "email": "ravi@vdtil.com", "first_name": "Ravi", "last_name": "Kumar",
    "phone_number": "9876543210", "role": "technician", "is_active": true
  }
}
```

Send the token on every other request:

```
Authorization: Bearer <token>
```

### Current user

```
GET /api/auth/me
```

Use it on app start to check the saved token. A `401` means the token is missing or expired, so send the user back to login.

---

## 2. Conventions

### Error format

Every error has the same shape:

```json
{
  "success": false,
  "error_code": "MISSING_REQUIRED_FIELDS",
  "message": "Please fill in all required fields: plant_location, contact_person.",
  "details": { "missing_fields": ["plant_location", "contact_person"] }
}
```

- Show `message` to the user. It is written for end users.
- `details` is optional. When it has `field` or `missing_fields`, use it to highlight form fields.

| HTTP | Meaning |
|---|---|
| 400 | Validation error (bad or missing field) |
| 401 | Not logged in / token expired |
| 403 | Logged in, but this role cannot do this |
| 404 | Record not found |
| 409 | Conflict (duplicate, or record is in use) |
| 500 | Server error |

### Dates: two formats

| Where | Example | How to read it |
|---|---|---|
| Fields computed by the new endpoints: `visit_date` in the calendar, `serviced_on`, `service_dates`, `next_service`, calendar `start_date` / `end_date` | `"2026-06-15"` | Plain date. Use it as is, or `DateTime.parse(v)`. |
| Database date columns on most other endpoints: `scheduled_date`, `start_date`, `end_date`, `service_date_1..8`, `original_visit_date`, … | `"2026-06-14T18:30:00.000Z"` | A timestamp for local midnight. **Always** convert with `DateTime.parse(v).toLocal()` and then use only the date part. Never use `v.substring(0, 10)` on these, because in India it gives the previous day. |

A helper that works for both formats:

```dart
DateTime? apiDate(String? v) {
  if (v == null || v.isEmpty) return null;
  final d = v.length == 10 ? DateTime.parse(v) : DateTime.parse(v).toLocal();
  return DateTime(d.year, d.month, d.day);
}

String toApiDate(DateTime d) =>
    '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
```

**Sending dates:** always send `YYYY-MM-DD` strings, e.g. `"2026-06-15"`.

**Showing dates:** the office uses `DD/MM/YYYY` (e.g. `15/06/2026`). Date fields should also let users type the date, not only pick it from a calendar.

### Roles

| Role | Can do |
|---|---|
| `admin` | Everything, including deletes and "Sync calendar" |
| `manager` | Create/edit clients, plants, AMCs, visits; exports |
| `engineer` | Create/edit clients, plants and visits; correct serviced pumps |
| `technician` | See and work **their own** visits: start, close, upload photos |
| `labour` | Read only |

---

## 3. How the data fits together

```
Client (company, e.g. "Cipla")
 └── Plant (site, e.g. "Kurkumbh 1": location, region, contact person)
      └── AMC contract (one plant, tenure, nature, 1–8 planned visit dates, pumps)
           ├── Pumps (serial no. + model)
           └── Visits (jobs). One is created automatically per planned AMC date.
                └── Pumps serviced (ticked when the visit is closed)
```

The behaviour the app relies on:

- **The AMC calendar creates visits automatically.** When an AMC is created or its dates change, the backend creates, moves or removes the matching visits. These visits have `category: "AMC Visit"` and `amc_visit_no: 1..8`.
- **Moving a visit's date updates the AMC calendar too**, and marks the visit `Rescheduled`.
- **Every visit must have a plant location and a client user name (contact person).** The backend rejects a visit without them.
- **Visit status is partly automatic:**
  - a closed job is always `Completed`
  - a `Planned` or `Rescheduled` visit whose date has passed shows as `Pending`
- **Closing an AMC visit records which pumps were serviced.** This builds each pump's own service history and its "next service" date.

### Job status vs visit status

These are two separate fields:

| Field | Values | What it tracks |
|---|---|---|
| `status` (job) | `Raised → Assigned → In Progress → Closed`, or `Cancelled` | The work-order pipeline. Transitions only go forward. |
| `visit_status` | `Planned`, `Completed`, `Pending`, `Rescheduled` | Where the visit stands against the schedule |

---

## 4. Plants

A client can have many plants. Each plant has its own location, region and contact person.

### List plants

```
GET /api/plants?client_id=5
GET /api/plants?search=pune
```

```json
{
  "success": true,
  "data": [
    {
      "id": 3,
      "client_id": 5,
      "client_name": "Cipla",
      "plant_name": "Kurkumbh 1",
      "location": "Plot 12, MIDC Kurkumbh",
      "region": "Pune",
      "contact_person": "Pradeep Rawde",
      "contact_phone": "9876543210",
      "contact_email": "pradeep@cipla.com",
      "amc_count": 2,
      "created_at": "...", "updated_at": "..."
    }
  ]
}
```

### Create plant (admin, manager, engineer)

```
POST /api/plants
```

```json
{
  "client_id": 5,
  "plant_name": "Kurkumbh 1",
  "location": "Plot 12, MIDC Kurkumbh",
  "region": "Pune",
  "contact_person": "Pradeep Rawde",
  "contact_phone": "9876543210",
  "contact_email": "pradeep@cipla.com"
}
```

- **Required:** `client_id`, `plant_name`, `location`, `contact_person`.
- A plant name must be unique within a client; a duplicate returns **409**.
- Returns **201** with the plant in `data`.

### Update plant (admin, manager, engineer)

```
PUT /api/plants/:id
```

Send only the fields that change. If `location`, `contact_person` or `contact_phone` change, the backend also updates visits at this plant that haven't started yet (job status `Raised` or `Assigned`).

### Delete plant (admin, manager)

```
DELETE /api/plants/:id
```

Returns **409** while any AMC uses the plant.

### Plants inside client details

`GET /api/clients/:id` now includes `plants: [...]`, and `GET /api/clients` includes `plant_count` for each client.

---

## 5. AMC contracts

### List

```
GET /api/amc?status=Active&client_id=5&plant_id=3&search=kurkumbh&page=1&limit=50
```

All filters are optional. `limit` can be up to 500. `search` matches the AMC ID, title, client, plant and location.

### Get one

```
GET /api/amc/:id
```

```json
{
  "success": true,
  "data": {
    "id": "AMC-0007",
    "client_id": 5,
    "client_name": "Cipla",
    "client_email": "accounts@cipla.com",
    "title": "Cipla KKB AMC",
    "plant_id": 3,
    "plant_name": "Kurkumbh 1",
    "plant_location": "Plot 12, MIDC Kurkumbh",
    "region": "Pune",
    "contact_person": "Pradeep Rawde",
    "contact_phone": "9876543210",
    "contact_email": "pradeep@cipla.com",
    "po_number": "4540382580",
    "start_date": "2026-03-31T18:30:00.000Z",
    "end_date": "2027-03-30T18:30:00.000Z",
    "value": "73432.00",
    "status": "Active",
    "nature": "Quarterly",
    "visit_count": 4,
    "breakdown_visit_count": 1,
    "pumps_count": 2,
    "per_pump_price": "36716.00",
    "total_price": "73432.00",
    "gst_percent": "18.00",
    "renewal_reminder_days": 30,
    "next_service_date": "...",
    "last_service_date": "...",
    "service_date_1": "2026-06-14T18:30:00.000Z",
    "service_date_2": "2026-09-14T18:30:00.000Z",
    "service_date_3": null,
    "service_date_4": null,
    "service_date_5": null,
    "service_date_6": null,
    "service_date_7": null,
    "service_date_8": null,
    "days_left": 117,
    "created_by_user_id": 1,
    "created_by_name": "John Doe",
    "services": ["Pump servicing", "Oil change"],
    "pumps": [
      {
        "id": 1,
        "serial_number": "5950",
        "model_number": "VVD",
        "service_dates": ["2026-06-16", "2026-09-15"],
        "breakdown_dates": [],
        "next_service": "2026-12-15"
      }
    ]
  }
}
```

About these fields:

- **Money fields** (`value`, `per_pump_price`, `total_price`, `gst_percent`) come as strings. Parse them with `double.parse`.
- **`po_number`** is used only in the Excel register. The office doesn't want it shown on app screens.
- **`pumps[].service_dates`** are the dates this particular pump was actually serviced, oldest first.
- **`pumps[].next_service`** is calculated as follows:
  - last service + the interval for the Nature (Monthly 1, Bimonthly 2, Quarterly 3, Semester 6, Annually 12 months)
  - with no service yet, the AMC's next planned visit
  - failing that, start date + interval
- **`status`** is `Active`, `Expiring Soon` or `Expired`.

### Create (admin, manager)

```
POST /api/amc
```

```json
{
  "client_id": 5,
  "plant_id": 3,
  "title": "Cipla KKB AMC",
  "start_date": "2026-04-01",
  "end_date": "2027-03-31",
  "value": 86650,
  "po_number": "4540382580",
  "nature": "Quarterly",
  "visit_count": 4,
  "service_date_1": "2026-06-15",
  "service_date_2": "2026-09-15",
  "service_date_3": "2026-12-15",
  "service_date_4": "2027-03-15",
  "breakdown_visit_count": 1,
  "renewal_reminder_days": 30,
  "pumps_count": 2,
  "per_pump_price": 36716,
  "total_price": 73432,
  "gst_percent": 18,
  "services": ["Pump servicing"],
  "pumps": [
    { "serial_number": "5950", "model_number": "VVD" },
    { "serial_number": "5681", "model_number": "VVD+RO2000" }
  ]
}
```

- **Required:** `client_id`, `title`, `start_date`, `end_date`, `value`.
- **Plant:** `plant_id` must belong to the client. The web app requires a plant; please do the same.
- **`visit_count`** is 1–8. If `visit_count = N`, then `service_date_1` … `service_date_N` are all required.
- **`nature`** is optional. Without it, the backend picks one from `visit_count`: 12+ Monthly, 6+ Bimonthly, 3+ Quarterly, 2 Semester, 1 Annually.
- **Response:** `data.visit_sync` reports what the AMC calendar created, e.g. `{ "created": 4, "updated": 0, "removed": 0 }`. Show something like "4 visits added to Visit Schedule".

### Update (admin, manager)

```
PUT /api/amc/:id
```

Send only the fields that change. When editing pumps:

- **Send each existing pump's `id` back** (`{ "id": 1, "serial_number": "...", "model_number": "..." }`). Without the id the pump is matched by serial number; a pump with neither is created fresh and its service history is lost.
- Pumps left out of the list are **deleted**, together with their service history.

Changing `service_date_*` or `visit_count` moves, adds or removes the linked planned visits. `data.visit_sync` reports what changed.

### Delete (admin)

```
DELETE /api/amc/:id
```

Planned visits that never started are deleted with the contract. Visits that are assigned or done stay as history.

---

## 6. AMC calendar

Client-wise and plant-wise view of all AMC visits in a year.

```
GET /api/amc/calendar?year=2026&fy=1&client_id=5&plant_id=3&status=Active
```

| Param | Meaning |
|---|---|
| `year` | Year. With `fy=1`, the financial-year start (2026 = Apr 2026 – Mar 2027). |
| `fy` | `1` = financial year (the office default), `0` = calendar year |
| `client_id`, `plant_id`, `status` | Optional filters |

```json
{
  "success": true,
  "year": 2026,
  "period": {
    "fy": true,
    "start": "2026-04-01",
    "end": "2027-03-31",
    "label": "FY 26-27",
    "months": [ { "y": 2026, "m": 4, "label": "Apr 26" }, "… 12 entries" ]
  },
  "summary": {
    "contracts": 7, "clients": 2, "plants": 3, "pumps": 24, "visits": 31,
    "by_status": { "Completed": 10, "Planned": 15, "Pending": 4, "Rescheduled": 2 }
  },
  "data": [
    {
      "id": "AMC-0007",
      "client_id": 5, "client_name": "Cipla",
      "plant_id": 3, "plant_name": "Kurkumbh 1", "plant_location": "...", "region": "Pune",
      "contact_person": "Pradeep Rawde", "contact_phone": "...", "contact_email": "...",
      "title": "Cipla KKB AMC", "status": "Active", "nature": "Quarterly",
      "start_date": "2026-04-01", "end_date": "2027-03-31", "days_left": 117,
      "register_status": "On Time",
      "visit_count": 4, "pumps_count": 2, "po_number": "4540382580",
      "per_pump_price": "36716.00", "total_price": "73432.00", "breakdown_visit_count": 1,
      "renewal_reminder_days": 30, "next_planned": "2026-12-15",
      "pumps": [ { "id": 1, "serial_number": "5950", "model_number": "VVD", "service_dates": ["2026-06-16"], "breakdown_dates": [], "next_service": "2026-09-16" } ],
      "visits": [
        {
          "id": "JOB-0041",
          "amc_visit_no": 1,
          "visit_date": "2026-06-15",
          "visit_status": "Completed",
          "status": "Closed",
          "category": "AMC Visit",
          "technician_names": "Hitesh Zambhare",
          "has_report": true,
          "remarks": null,
          "contact_person": "Pradeep Rawde",
          "plant_location": "Plot 12, MIDC Kurkumbh"
        },
        {
          "id": null,
          "amc_visit_no": 4,
          "visit_date": "2027-03-15",
          "visit_status": "Planned",
          "unsynced": true
        }
      ]
    }
  ]
}
```

- **Building the grid:** use `period.months` for the columns, so FY order is Apr → Mar. Put each visit in the column matching the year and month of its `visit_date`.
- **`register_status`** is `Expired`, `About To Expire` (within `renewal_reminder_days`) or `On Time`.
- **`unsynced: true` / `id: null`:** a calendar date that isn't on the Visit Schedule yet, so it can't be edited. Open the AMC instead, or ask an admin to run Sync.
- **Tapping a visit with an `id`:** open it with `GET /api/jobs/:id` and edit it with `PUT /api/jobs/:id` (see [7](#7-visits-jobs)).

### Sync calendar (admin only)

```
POST /api/amc/sync-visits
```

Creates Visit Schedule entries for the **upcoming** calendar dates of every running AMC. Returns `{ "contracts": 6, "created": 12, "updated": 0, "removed": 0, "failed": [] }`.

---

## 7. Visits (jobs)

A "visit" is a job. The web app labels this screen "Visit Scheduled".

### Visit fields

These fields appear on every job in the list and detail endpoints:

| Field | Type | Notes |
|---|---|---|
| `id` | string | `JOB-0041` |
| `title` | string | AMC visits: `AMC Visit 2/4 — <AMC title>` |
| `client_id`, `client_name` | | |
| `plant_id`, `plant_name` | int?, string? | |
| `plant_location` | string | **Mandatory** on every visit |
| `contact_person` | string | **Mandatory** ("Client User Name") |
| `contact_phone` | string? | |
| `remarks` | string? | |
| `category` | string | Visit type, see [13](#13-enums-and-fixed-values) |
| `status` | string | Job status |
| `visit_status` | string | **Effective** status, already including the automatic Completed/Pending. Show this one. |
| `visit_status_set` | string | The status as stored, before the automatic rules. Use it to pre-fill the edit form. |
| `amc_id`, `amc_title`, `amc_plant_name` | | Set when the visit is linked to an AMC |
| `amc_visit_no` | int? | 1–8 for visits generated from the AMC calendar |
| `original_visit_date` | date? | First planned date, when the visit was rescheduled |
| `scheduled_date` | date? | Single-day visit |
| `start_date`, `end_date` | date? | Multi-day visit (instead of `scheduled_date`) |
| `technicians` | `[{id, name, phone}]` | |
| `priority`, `amount`, `raised_date`, `closed_date` | | |

### List visits

```
GET /api/jobs?limit=100&page=1
```

| Filter | Example |
|---|---|
| `status` | `Assigned` |
| `visit_status` | `Pending` |
| `category` | `AMC Visit` |
| `client_id`, `plant_id`, `technician_id`, `amc_id` | |
| `visit_from`, `visit_to` | `2026-06-01` (filters on the visit date) |
| `from_date`, `to_date` | Filters on the **raised** date |
| `search` | Matches the job ID, title, location and contact person |

### Get one visit

```
GET /api/jobs/:id
```

Includes everything above, plus:
- `images`
- `reports`
- `amc_pumps` and `serviced_pumps` (see [8](#8-pumps-serviced-on-a-visit))

### Create a visit (admin, manager, engineer)

```
POST /api/jobs
```

```json
{
  "title": "Breakdown — vacuum pump noise",
  "client_id": 5,
  "plant_id": 3,
  "plant_location": "Plot 12, MIDC Kurkumbh",
  "contact_person": "Pradeep Rawde",
  "contact_phone": "9876543210",
  "category": "Breakdown",
  "priority": "High",
  "visit_status": "Planned",
  "scheduled_date": "2026-12-10",
  "technician_ids": [7, 9],
  "amc_id": "AMC-0007",
  "remarks": "Pump 5950 noisy",
  "description": "Client called at 10am",
  "amount": 0
}
```

- **Required:** `title`, `client_id`, `plant_location`, `contact_person`.
  - If you send `plant_id` (or an `amc_id` whose AMC has a plant), the backend fills in missing location and contact details from the plant.
  - The form should still prefill these fields from the plant and require them.
- **Date:** send either `scheduled_date` (one day) **or** `start_date` + `end_date` (a range), not both.
- **Technicians:** assigning any sets the status to `Assigned`, and each technician gets a WhatsApp message.
- **AMC visits:** these are created automatically from the AMC calendar. Only use this endpoint with `amc_id` for an **extra** visit outside the plan.

### Edit a visit (admin, manager, engineer)

```
PUT /api/jobs/:id
```

Send only the fields that change:

```json
{
  "scheduled_date": "2026-12-12",
  "technician_ids": [7],
  "visit_status": "Planned",
  "plant_location": "...",
  "contact_person": "...",
  "contact_phone": "...",
  "remarks": "Client asked to move",
  "category": "AMC Visit",
  "plant_id": 3
}
```

- **Changing the date:**
  - Unless you also send `visit_status`, the visit becomes `Rescheduled` and `original_visit_date` keeps the first date.
  - For an AMC calendar visit, the AMC's `service_date_N` is updated as well.
- **`technician_ids`:** send it only when the technicians actually changed. Technicians who weren't on the visit before get a WhatsApp message.
- **`plant_location` / `contact_person`:** these can't be cleared.

### Change job status

```
PATCH /api/jobs/:id/status
```

```json
{ "status": "In Progress" }
```

- Transitions go one step forward only: `Raised → Assigned → In Progress → Closed`.
- **Technicians** can only change visits where they are the **primary** (first) technician, and cannot cancel.
- **Closing** needs at least one technician on the visit. On an AMC visit it also records the serviced pumps (see the next section).
- **Cancelling:** `{ "status": "Cancelled", "cancel_reason": "Client shut down" }`. Admin/manager only, and only while the job is `Raised` or `Assigned`.

### Photos

Closing usually includes completion photos. Uploading one takes two calls:

```
1) POST /api/upload?entity_type=job&entity_id=JOB-0041
   multipart/form-data, field name "images" (one or more files)
   → data: [{ original_name, file_url, mime_type, file_size_bytes }]

2) POST /api/jobs/JOB-0041/images
   { "file_name": "...", "file_url": "...", "mime_type": "image/jpeg", "file_size_bytes": 12345 }
```

- Up to 20 images per visit.
- JPEG, PNG or WebP.

---

## 8. Pumps serviced on a visit

Each pump keeps its own service history (the office's "Calender" sheet).

### On the close screen

`GET /api/jobs/:id` returns:

```json
"amc_pumps": [
  { "id": 1, "serial_number": "5950", "model_number": "VVD" },
  { "id": 2, "serial_number": "5681", "model_number": "VVD+RO2000" }
],
"serviced_pumps": [
  { "pump_id": 1, "serviced_on": "2026-06-15" }
]
```

When `amc_pumps` is not empty, show a checklist with **all pumps ticked by default**. Then close with:

```
PATCH /api/jobs/:id/status
```

```json
{ "status": "Closed", "pump_ids": [1, 2] }
```

- **`pump_ids` left out:** all of the AMC's pumps are recorded as serviced.
- **`pump_ids: []`:** no pumps are recorded.
- **Recorded date:** the visit date, or today if the visit date is still in the future.

### Correct later (admin, manager, engineer)

```
PUT /api/jobs/:id/pumps
```

```json
{ "pump_ids": [1], "serviced_on": "2026-06-16" }
```

This replaces the earlier record for that visit. On a `Breakdown` visit, the dates go into the pump's `breakdown_dates` rather than `service_dates`.

---

## 9. Technician app: my visits & dashboard

### My visits

```
GET /api/jobs/by-user/:user_id?status=Assigned&page=1&limit=50
```

- `:user_id` is the logged-in **user** id (`user.id` from login), not the technician id.
- Each job has all the visit fields from [7](#7-visits-jobs).
- **404 with `TECHNICIAN_NOT_FOUND`:** no technician profile is linked to this user. Show "Contact your administrator".

### My dashboard

```
GET /api/dashboard/my
```

Returns, for the technician's **primary** visits:
- stats
- job status breakdown
- the last 6 months
- `today_visits` and `upcoming_visits` (next 14 days)

Each visit in those lists includes `site_location` (the plant location, or the client address), `contact_person` and `client_phone`.

### My data (recent jobs + reports)

```
GET /api/my-data
```

Recent jobs include `plant_name`, `plant_location`, `contact_person`, `contact_phone`, `remarks` and `visit_status`.

### Admin / manager dashboard

```
GET /api/dashboard
```

`data.amc_overview` holds the AMC & Service tiles:

```json
{
  "total_amc_clients": 18,
  "total_amc_plants": 31,
  "total_amc_pumps": 254,
  "running_contracts": 42,
  "upcoming_amc_visits": 12,
  "pending_visits": 5,
  "completed_visits_this_year": 140,
  "completed_visits_this_month": 9,
  "amc_expiring_soon": 4,
  "pending_service_visits": 2,
  "expiring_contracts": [ { "id": "AMC-0003", "title": "...", "end_date": "...", "days_left": 12, "client_name": "...", "plant_name": "..." } ],
  "upcoming_visits":    [ { "id": "JOB-0050", "visit_date": "...", "visit_status": "Planned", "client_name": "...", "plant_name": "...", "plant_location": "...", "technician_names": "..." } ]
}
```

- `upcoming_amc_visits` counts the next 30 days.
- `pending_service_visits` counts pending Service and Breakdown visits.

---

## 10. Excel downloads

All of these return an `.xlsx` file (`Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`). The file name is in `Content-Disposition`.

| What | Endpoint | Who |
|---|---|---|
| **Full workbook** (office format) | `GET /api/amc/export/full?year=2026&fy=1` | admin, manager |
| AMC calendar only | `GET /api/amc/export/excel?year=2026&fy=1` | admin, manager |
| Visit Schedule | `GET /api/reports/visit-schedule/excel?from_date=2026-04-01&to_date=2027-03-31` | logged-in users |
| Visit Planner | `GET /api/reports/visit-planner/excel?from_date=2026-12-07&to_date=2027-01-17` | logged-in users |

### Full workbook

The sheets, in order:

1. **`26-27`**: AMC register (status, days left, company, plant, region, user, PO, pumps, tenure, services, nature, breakdown, per pump, total, per visit)
2. **Calender**: one row per pump with its 1st–8th service dates, breakdown dates and next service
3. **Visit Planner**: technicians × days
4. **Visit Schedule**: every visit in the year
5. **Month View**
6. **Region**

Optional params:
- `client_id`, `plant_id`, `status`
- `planner_from` / `planner_to` (default this week + 6 weeks, at most 93 days)

### Visit Schedule

Columns: Sr. No., Visit Date, Client Name, Plant Location, Visit Type, Technician Name, Client User Name, Plant Name, Contact No., Visit Status, Remarks, Service Report, Visit ID, AMC ID.

- **Period:** use `from_date` / `to_date`, or `month` + `year` (+ optional `day`).
- **Filters:** `client_id`, `plant_id`, `technician_id`, `status`, `visit_status`, `category`, `amc_id`.
- **JSON version** (for an in-app list): `GET /api/reports/visit-schedule` with the same params plus `page`/`limit`.

### Downloading in Flutter (dio)

```dart
Future<File> downloadExcel(Dio dio, String path, Map<String, dynamic> query, String fileName) async {
  final res = await dio.get<List<int>>(
    path,
    queryParameters: query,
    options: Options(responseType: ResponseType.bytes),
  );
  final dir = await getApplicationDocumentsDirectory();   // path_provider
  final file = File('${dir.path}/$fileName');
  await file.writeAsBytes(res.data!);
  return file;                                            // then OpenFilex.open(file.path) or share_plus
}

// Example: full workbook for FY 26-27
await downloadExcel(dio, '/amc/export/full', {'year': 2026, 'fy': 1}, 'AMC_Calendar_FY26-27_Full.xlsx');
```

An error on these endpoints still comes back as JSON. With `ResponseType.bytes`, decode it with `jsonDecode(utf8.decode(bytes))` to show the message.

---

## 11. Common app flows, step by step

### A. Technician: do a visit

1. `GET /api/jobs/by-user/:userId`. List the visits, sorted by visit date.
2. Show `client_name`, `plant_name`, `plant_location`, `contact_person` / `contact_phone` (tap to call) and `visit_status`.
3. Start: `PATCH /api/jobs/:id/status` with `{ "status": "In Progress" }`.
4. Close:
   1. `GET /api/jobs/:id` to load `amc_pumps`.
   2. Show the photo picker and the pump checklist, with all pumps ticked.
   3. Upload the photos (see [7 → Photos](#photos)).
   4. `PATCH /api/jobs/:id/status` with `{ "status": "Closed", "pump_ids": [...] }`.

### B. Office: reschedule a visit

1. `GET /api/jobs/:id`
2. Show a date field that accepts **typing** (`DD/MM/YYYY`) and a calendar picker.
3. `PUT /api/jobs/:id` with `{ "scheduled_date": "YYYY-MM-DD" }`. The visit becomes `Rescheduled`, and an AMC visit also updates the AMC calendar.

### C. Office: new AMC for a new plant

1. `POST /api/plants`, or pick one from `GET /api/plants?client_id=`.
2. `POST /api/amc` with `plant_id`, `visit_count`, `service_date_1..N` and `pumps`.
3. Show `data.visit_sync.created` ("4 visits added to Visit Schedule").

### D. Office: schedule an extra / breakdown visit

1. Pick the client, then a plant (`GET /api/plants?client_id=`).
2. Prefill `plant_location`, `contact_person` and `contact_phone` from the plant. Keep them editable but required.
3. `POST /api/jobs` with `category`, `visit_status: "Planned"`, a date, `technician_ids` and `remarks`.

---

## 12. Dart models

```dart
class Plant {
  final int id;
  final int clientId;
  final String? clientName;
  final String plantName;
  final String? location;
  final String? region;
  final String? contactPerson;
  final String? contactPhone;
  final String? contactEmail;

  Plant.fromJson(Map<String, dynamic> j)
      : id = j['id'],
        clientId = j['client_id'],
        clientName = j['client_name'],
        plantName = j['plant_name'],
        location = j['location'],
        region = j['region'],
        contactPerson = j['contact_person'],
        contactPhone = j['contact_phone'],
        contactEmail = j['contact_email'];
}

class AmcPump {
  final int id;
  final String serialNumber;
  final String modelNumber;
  final List<DateTime> serviceDates;
  final List<DateTime> breakdownDates;
  final DateTime? nextService;

  AmcPump.fromJson(Map<String, dynamic> j)
      : id = j['id'],
        serialNumber = j['serial_number'] ?? '',
        modelNumber = j['model_number'] ?? '',
        serviceDates = ((j['service_dates'] ?? []) as List).map((d) => apiDate(d)!).toList(),
        breakdownDates = ((j['breakdown_dates'] ?? []) as List).map((d) => apiDate(d)!).toList(),
        nextService = apiDate(j['next_service']);
}

class Technician {
  final int id;
  final String name;
  final String? phone;
  Technician.fromJson(Map<String, dynamic> j) : id = j['id'], name = j['name'], phone = j['phone'];
}

class Visit {
  final String id;
  final String title;
  final int clientId;
  final String? clientName;
  final int? plantId;
  final String? plantName;
  final String? plantLocation;
  final String? contactPerson;
  final String? contactPhone;
  final String? remarks;
  final String category;          // visit type
  final String status;            // job status
  final String visitStatus;       // effective: Planned / Completed / Pending / Rescheduled
  final String? visitStatusSet;   // stored value, for the edit form
  final String? amcId;
  final int? amcVisitNo;
  final DateTime? scheduledDate;
  final DateTime? startDate;
  final DateTime? endDate;
  final DateTime? originalVisitDate;
  final List<Technician> technicians;
  final List<AmcPump> amcPumps;               // only from GET /jobs/:id
  final Map<int, DateTime> servicedPumps;     // pump_id → serviced_on

  DateTime? get visitDate => scheduledDate ?? startDate;

  Visit.fromJson(Map<String, dynamic> j)
      : id = j['id'],
        title = j['title'] ?? '',
        clientId = j['client_id'],
        clientName = j['client_name'],
        plantId = j['plant_id'],
        plantName = j['plant_name'] ?? j['amc_plant_name'],
        plantLocation = j['plant_location'],
        contactPerson = j['contact_person'],
        contactPhone = j['contact_phone'],
        remarks = j['remarks'],
        category = j['category'] ?? 'Service',
        status = j['status'],
        visitStatus = j['visit_status'] ?? 'Planned',
        visitStatusSet = j['visit_status_set'],
        amcId = j['amc_id'],
        amcVisitNo = j['amc_visit_no'],
        scheduledDate = apiDate(j['scheduled_date']),
        startDate = apiDate(j['start_date']),
        endDate = apiDate(j['end_date']),
        originalVisitDate = apiDate(j['original_visit_date']),
        technicians = ((j['technicians'] ?? []) as List).map((t) => Technician.fromJson(t)).toList(),
        amcPumps = ((j['amc_pumps'] ?? []) as List).map((p) => AmcPump.fromJson(p)).toList(),
        servicedPumps = {
          for (final s in (j['serviced_pumps'] ?? []) as List) s['pump_id'] as int: apiDate(s['serviced_on'])!
        };
}
```

---

## 13. Enums and fixed values

| Name | Values |
|---|---|
| Job `status` | `Raised`, `Assigned`, `In Progress`, `Closed`, `Cancelled` |
| `visit_status` | `Planned`, `Completed`, `Pending`, `Rescheduled` |
| Visit type (`category`) | `AMC Visit`, `Service`, `Breakdown`, `Installation & Commissioning`, `Inspection`, `Workshop`, `Trial`, `Office`, `Office Visit`, `Vendor Visit`, `Trial Pump Installation` |
| `priority` | `Low`, `Medium`, `High`, `Critical` |
| AMC `status` | `Active`, `Expiring Soon`, `Expired` |
| AMC `nature` | `Monthly`, `Bimonthly`, `Quarterly`, `Semester`, `Annually` |
| Calendar `register_status` | `Expired`, `About To Expire`, `On Time` |
| Max AMC visits | 8 (`service_date_1` … `service_date_8`) |

### Suggested status colours

These match the web app:

| Visit status | Colour |
|---|---|
| Completed | green `#D1FAE5` / text `#065F46` |
| Planned | blue `#DBEAFE` / text `#1D4ED8` |
| Rescheduled | amber `#FEF3C7` / text `#B45309` |
| Pending | red `#FEE2E2` / text `#B91C1C` |
