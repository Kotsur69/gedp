# GEDP — Global Employee Development Program

**Annual performance goals, validation workflow, ratings, employee CV, and HR analytics platform.**
Employees set Group, Performance (weighted to 100%) and Development goals, direct managers (N+1) review, edit, return, approve and rate them, higher-level managers monitor subtree progress, and HR oversees cycles, audited corrections, Excel/GDPR exports and an append-only audit trail.

> This is the public, debranded edition of an enterprise HR application built for production.
> The brand, organisation chart, goal texts and all data here are synthetic for demonstration.
> The architecture, domain rules, permissions, database hardening and features are the real thing.

**Live demo: [gedp-demo-app.vercel.app](https://gedp-demo-app.vercel.app)** — click **Enter interactive demo**
(no password needed). Every visitor gets a **private, isolated 2-hour sandbox** with four ready-to-use
personas (**Employee**, **Manager N+1**, **Peer Direct Report**, and **HR Admin**) so you can test the
full employee → N+1 → HR lifecycle end-to-end without affecting other visitors.

## What you can try in the live demo

1. **Set 2027 goals as Employee (*Anna Nowak*):** acknowledge the 3 Group goals (including a personal H&S commitment), add Performance goals summing to 100% (or click **Copy from previous year** to import from Anna's completed 2026 plan), and add a Development goal.
2. **Submit for validation:** once the closing checklist turns green, send your plan to your direct manager (`Draft` → `In validation`).
3. **Switch to Manager (N+1) (*Piotr Kowalski*) in one click:** use the role switcher in the top demo bar to immediately see Anna's submitted plan (plus Tomasz Zieliński's pre-submitted plan) in **My team** — test N+1 edit mode with side-by-side diffs, send changes back, return with a comment, approve, cascade a team goal, and enter a 1–5 Performance & Potential rating.
4. **Printable Document, Ratings & CV:** open the A4 print-ready **GEDP Document** (**Print / Save as PDF**), inspect Anna's 2026 rating under **My information → Ratings**, and edit her structured 7-section **CV**.
5. **HR Admin (*Katarzyna Wiśniewska*):** explore org-wide **Reports**, download `.xlsx` workbooks, browse the **Audit Log**, preview an import file, and test HR corrections or status reverts on your sandbox documents. Global HR configuration (cycles, catalogues, content blocks, shared company records) is read-only in demo mode.

Your sandbox resets automatically after 2 hours of inactivity, or immediately via **Reset demo**.

## Features

**Goal Centre & Workflow**
- Three-part annual plan: mandatory **Group goals** (Leadership, Company Values, H&S commitment), weighted **Performance goals** (100% sum, min/max counts, target types, start/due dates, copy from previous year), and **Development goals** (focus areas, competency catalogue or custom competency)
- Full two-way N+1 validation workflow (`Draft` → `In validation` → `Returned` / `Changed by N+1` → `Approved`), with immutable JSONB revision snapshots and side-by-side diffs for both sides
- Team goal cascading: N+1 assigns one goal to selected direct reports (and optionally themselves) in one transaction
- Year-end 1–5 Performance & Potential ratings with comments, visible to the employee and reporting chain

**Employee Profile & Output**
- Structured 7-section employee CV (header + work experience, non-professional activities, languages with CEFR/native rule, academic education, executive education, achievements, management experience)
- Print-ready A4 **GEDP Document** rendered via browser print styles (black-and-white safe, clean page breaks, full history)
- Bilingual interface (**Polish / English**) with light and dark themes

**HR Panel, Analytics & Security**
- Server-enforced visibility: Employee (own), N+1 (direct reports + validation), N+2+ (read-only subtree), HR (company-wide)
- Interactive organisation & direct-report dashboard charts + 5 HR/manager reports with `.xlsx` export
- Cycle configuration, two-step validated `.xlsx`/`.csv` import (structure & goals), GDPR personal data export, audited HR corrections and status reverts
- Least-privilege PostgreSQL role (`gedp_app`), Row-Level Security on every table, append-only `audit_log` and `document_revision`, nonce-based CSP, and transactional notification outbox

## Tech stack

| Layer | Choice |
|-------|--------|
| App | Next.js 16 (App Router, Cache Components), React 19, TypeScript |
| UI | Tailwind CSS v4, custom accessible components, light & dark themes, `next-intl` (PL/EN) |
| Data | PostgreSQL 16 + Prisma 7 (`@prisma/adapter-pg`), ordered SQL migrations with RLS & append-only grants |
| Auth | Auth.js v5 (JWT sessions, sliding idle timeout, token-scoped demo sandbox provider) |
| Export | `exceljs` for multi-sheet `.xlsx` reports & GDPR exports |
| Tests | Vitest (1,500+ unit & DB tests) + Playwright E2E suite |

## Demo mode (`DEMO_MODE=true`)

When `DEMO_MODE=true`:
- `/login` replaces password login with one-click demo role entry cards
- each visitor receives an isolated 2-hour `demo_sandbox` (4 temporary personas, pre-seeded 2026 history + 2027 pending review)
- cross-visitor isolation hides other visitors' temporary sandboxes from Reports, Statistics, HR lists, Exports and Audit Log
- global HR writes (cycles, catalogues, content blocks, CSV import confirm, shared company records) are blocked server-side, and outgoing SMTP notifications are suppressed
- expired sandboxes are purged automatically through scoped `SECURITY DEFINER` PostgreSQL functions (keeping `audit_log` and `document_revision` append-only for `gedp_app`)

Without `DEMO_MODE=true`, none of the demo UI or guards appear and the application behaves as a standard enterprise deployment.

## Running locally

Requirements: Node.js 22 LTS and PostgreSQL 16.

```bash
npm ci
cp .env.example .env
# Set DATABASE_URL, AUTH_SECRET (`npx auth secret`), and DEMO_MODE=true (or AUTH_DEV_LOGIN=true)
# Put owner URL in .env.migrate as MIGRATE_DATABASE_URL, then:
npx prisma migrate deploy
npm run db:seed
npm run dev     # http://localhost:3000
```

```bash
npm test            # Vitest unit tests
npm run typecheck   # next typegen + tsc --noEmit
npm run lint        # ESLint
npm run build       # prisma generate + next build
```

## About

Designed and built end-to-end by **Mateusz Mazur** — domain analysis, PostgreSQL data model & security hardening, validation & diff engine, bilingual UI, reporting, exports and deployment.
GitHub: [Kotsur69](https://github.com/Kotsur69) · LinkedIn: [Mateusz Mazur](https://www.linkedin.com/in/mateusz-mazur-041670302)
